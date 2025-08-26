console.log("Background service worker loaded");

// Setup periodic alarm every 1 minute on install and startup
chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create('periodicSync', { periodInMinutes: 1 });
});
chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create('periodicSync', { periodInMinutes: 1 });
});

// Listen for messages from popup:
// - 'authenticate' to get OAuth token interactively
// - {action: 'manualSync'} to trigger sync manually
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message === "authenticate") {
    chrome.identity.getAuthToken({ interactive: true }, (token) => {
      if (chrome.runtime.lastError || !token) {
        sendResponse({ success: false, error: chrome.runtime.lastError?.message || "No token received" });
      } else {
        console.log("OAuth token obtained interactively.");
        // Save the token persistently
        chrome.storage.local.set({ authToken: token }, () => {
          sendResponse({ success: true, token });
        });
      }
    });
    return true; // Keep message channel open for async response
  }

  if (message.action === 'manualSync') {
    chrome.storage.local.get('authToken', async ({ authToken }) => {
      if (!authToken) {
        sendResponse({ success: false, error: 'No auth token available' });
        return;
      }
      try {
        const freshToken = await getValidToken(authToken);
        if (!freshToken) {
          sendResponse({ success: false, error: 'Unable to refresh token silently.' });
          return;
        }
        await fetchAndSyncEmails(freshToken);
        sendResponse({ success: true });
      } catch (e) {
        sendResponse({ success: false, error: e.message });
      }
    });
    return true;
  }
});

// Alarm listener triggers periodic background sync every minute
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === 'periodicSync') {
    try {
      const { authToken } = await chrome.storage.local.get('authToken');
      if (!authToken) {
        console.log('No auth token in storage; skipping background sync.');
        return;
      }
      const token = await getValidToken(authToken);
      if (!token) {
        console.log('Failed to refresh token; removing stored token and skipping sync.');
        await chrome.storage.local.remove('authToken');
        return;
      }
      await fetchAndSyncEmails(token);
      console.log('Background sync complete.');
    } catch (error) {
      console.error('Background sync error:', error);
    }
  }
});

// Silent token refresh helper
function getValidToken(oldToken) {
  return new Promise((resolve) => {
    chrome.identity.getAuthToken({ interactive: false }, (token) => {
      if (chrome.runtime.lastError) {
        console.warn('Silent token refresh failed:', chrome.runtime.lastError.message);
        resolve(null);
      } else {
        resolve(token || oldToken);
      }
    });
  });
}

// Main syncing function with extended query and deduplication
async function fetchAndSyncEmails(token) {
  const rawQuery = '(placement OR interview OR "job offer" OR "recruitment drive" OR "campus recruitment" OR ' +
    '"group discussion" OR "aptitude test" OR "technical test" OR "pre-placement talk" OR orientation OR webinar OR ' +
    '"form submission" OR "google form" OR "registration form" OR "resume submission" OR hiring) newer_than:7d';
  const query = encodeURIComponent(rawQuery);

  const emails = await fetchPlacementEmails(token, query);
  console.log(`Fetched ${emails.length} emails from Gmail.`);

  if (!emails.length) {
    console.log('No emails found to process.');
    return;
  }

  let { processedEmailIds = [] } = await chrome.storage.local.get('processedEmailIds');
  const processedIdsSet = new Set(processedEmailIds);

  const newEmails = emails.filter(email => !processedIdsSet.has(email.id));
  console.log(`Found ${newEmails.length} new emails to process.`);

  if (!newEmails.length) {
    console.log('No new emails to add to calendar.');
    return;
  }

  const newlyProcessedIds = [];

  for (const email of newEmails) {
    try {
      const event = extractEventDetails(email);
      // Log concise event info only
      console.log('Adding calendar event:', {
        summary: event.summary,
        startTime: event.startTime,
        endTime: event.endTime
      });
      await addEventToCalendar(token, event);
      newlyProcessedIds.push(email.id);
    } catch (err) {
      console.error(`Failed to add event for email id ${email.id}:`, err);
    }
  }

  processedEmailIds = processedEmailIds.concat(newlyProcessedIds);
  if (processedEmailIds.length > 1000) {
    processedEmailIds = processedEmailIds.slice(-1000); // prune to last 1000 IDs
  }

  await chrome.storage.local.set({ processedEmailIds });
  console.log(`Updated processedEmailIds list: now tracking ${processedEmailIds.length} emails.`);
}

// Gmail API: fetch emails list and full message details
async function fetchPlacementEmails(token, query) {
  const url = `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${query}&maxResults=10`;

  const response = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });

  if (!response.ok) {
    throw new Error(`Gmail API fetch failed: ${response.status} ${response.statusText}`);
  }

  const data = await response.json();
  if (!data.messages) return [];

  return Promise.all(
    data.messages.map(async (msg) => {
      const msgResp = await fetch(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${msg.id}?format=full`,
        { headers: { Authorization: 'Bearer ' + token } }
      );

      if (!msgResp.ok) {
        throw new Error(`Failed to fetch message ${msg.id}: ${msgResp.statusText}`);
      }
      return msgResp.json();
    })
  );
}

function base64UrlDecode(str) {
  str = str.replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  try {
    return atob(str);
  } catch (e) {
    console.warn('Failed to decode base64url string:', e);
    return '';
  }
}

function getBodyFromEmail(email) {
  if (email.payload.parts && email.payload.parts.length) {
    for (const part of email.payload.parts) {
      if (part.mimeType === 'text/plain' && part.body?.data) {
        return base64UrlDecode(part.body.data);
      }
      if (part.parts && part.parts.length) {
        for (const subPart of part.parts) {
          if (subPart.mimeType === 'text/plain' && subPart.body?.data) {
            return base64UrlDecode(subPart.body.data);
          }
        }
      }
    }
  }
  if (email.payload.body?.data) {
    return base64UrlDecode(email.payload.body.data);
  }
  return '';
}

function parsePossibleEuropeanDate(dateStr) {
  const match = dateStr.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  if (match) return new Date(Number(match[3]), Number(match[2]) - 1, Number(match[1]));
  return new Date(dateStr);
}

function extractEventDetails(email) {
  const subjectHeader = email.payload.headers.find(h => h.name === 'Subject');
  const subject = subjectHeader?.value || "";

  const body = getBodyFromEmail(email);
  const textToParse = subject ? (body + ' ' + subject).toLowerCase().trim() : body.toLowerCase().trim();

  // Removed verbose logging of full email text to keep console clean
  // You can uncomment below line if you want minimal subject trace log
  // console.log('Processing event subject:', subject);

  let eventDate = new Date();
  let startTime = null, endTime = null;

  if (textToParse.includes('day after tomorrow')) eventDate.setDate(eventDate.getDate() + 2);
  else if (textToParse.includes('tomorrow')) eventDate.setDate(eventDate.getDate() + 1);
  else if (textToParse.includes('today')) eventDate = new Date();
  else {
    const datePatterns = [
      /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}[a-z]{0,2},?\s+\d{4}/i,
      /\b\d{1,2}[a-z]{0,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*,?\s+\d{4}/i,
      /\b\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}/i,
      /\d{4}[\/\-]\d{1,2}[\/\-]\d{1,2}/i,
    ];
    let matchedDateStr = null;
    for (const pattern of datePatterns) {
      const m = textToParse.match(pattern);
      if (m) {
        matchedDateStr = m[0];
        break;
      }
    }
    if (matchedDateStr) {
      let cleanedDate = matchedDateStr.replace(/(\d+)(st|nd|rd|th)/i, '$1');
      cleanedDate = cleanedDate.replace(/-/g, '/');
      let parsedDate;
      if (/^\d{1,2}[\/\-]\d{1,2}[\/\-]\d{4}$/.test(cleanedDate)) parsedDate = parsePossibleEuropeanDate(cleanedDate);
      else parsedDate = new Date(cleanedDate);
      if (!isNaN(parsedDate.getTime())) eventDate = parsedDate;
      else console.warn('Parsed date invalid, defaulting to now.');
    } else {
      console.warn('No date found, defaulting to now.');
    }
  }

  const timePattern = /(\d{1,2}:\d{2}\s?(am|pm))/gi;
  const timeMatches = textToParse.match(timePattern);

  if (timeMatches && timeMatches.length) {
    const [start] = timeMatches;
    const [startHour, startMinute] = parseTime(start);
    eventDate.setHours(startHour, startMinute, 0);
    startTime = new Date(eventDate);

    if (timeMatches.length >= 2) {
      const end = timeMatches[1];
      const [endHour, endMinute] = parseTime(end);
      eventDate.setHours(endHour, endMinute, 0);
      endTime = new Date(eventDate);
    } else {
      endTime = new Date(startTime);
      endTime.setHours(endTime.getHours() + 2);
    }
  } else {
    startTime = new Date(eventDate);
    startTime.setHours(10, 0, 0);
    endTime = new Date(startTime);
    endTime.setHours(11, 0, 0);
  }

  const summary = subject.trim() || (body.substring(0, 40) + '...').replace(/\s+/g, ' ').trim() || 'Placement Event';

  return {
    summary,
    description: `${body}\n\nSubject: ${subject}`.trim(),
    startTime: startTime.toISOString(),
    endTime: endTime.toISOString(),
  };
}

function parseTime(timeStr) {
  const regex = /(\d{1,2}):(\d{2})\s?(am|pm)/i;
  const match = timeStr.match(regex);
  if (!match) return [10, 0];

  let hour = parseInt(match[1], 10);
  let minute = parseInt(match[2], 10);
  const amPm = match[3].toUpperCase();

  if (amPm === 'PM' && hour !== 12) hour += 12;
  if (amPm === 'AM' && hour === 12) hour = 0;

  return [hour, minute];
}

async function addEventToCalendar(token, event) {
  const url = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      summary: event.summary,
      description: event.description,
      start: { dateTime: event.startTime },
      end: { dateTime: event.endTime },
      reminders: { useDefault: true },
    }),
  });

  const responseText = await response.text();
  let json;
  try {
    json = JSON.parse(responseText);
  } catch {
    json = responseText;
  }

  console.log('Calendar API response:', response.status, response.statusText, json.id || json.error);

  if (!response.ok) {
    throw new Error(`Calendar API Error: ${response.status} ${response.statusText} - ${responseText}`);
  }

  return json;
}
