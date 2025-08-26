document.addEventListener('DOMContentLoaded', () => {
  chrome.storage.local.get(['authToken'], (result) => {
    if (result.authToken) {
      // Token exists, user is logged in
      document.getElementById('authBtn').style.display = 'none';
      document.getElementById('result').textContent = 'Logged in! Placements will sync automatically.';
    } else {
      // No token: show login button
      document.getElementById('authBtn').style.display = 'block';
      document.getElementById('result').textContent = 'Please log in to sync placement events.';
    }
  });

  document.getElementById('authBtn').onclick = () => {
    chrome.runtime.sendMessage('authenticate', (response) => {
      if (!response) {
        document.getElementById('result').textContent = 'Background script not responding. Please reload the extension.';
        console.error('No response from background service worker');
        return;
      }
      if (response.success) {
        // Save the token persistently
        chrome.storage.local.set({ authToken: response.token }, () => {
          document.getElementById('authBtn').style.display = 'none';
          document.getElementById('result').textContent = 'Login successful! Placements will sync automatically.';
          // Optionally trigger an immediate sync in the background:
          chrome.runtime.sendMessage({ action: 'manualSync' }, (syncResponse) => {
            if (syncResponse && syncResponse.success) {
              console.log('Manual sync triggered successfully.');
            } else {
              console.warn('Manual sync failed or no response:', syncResponse);
            }
          });
        });
      } else {
        document.getElementById('result').textContent = 'Login failed: ' + (response.error || 'Unknown error');
        console.error('Login failed:', response.error);
      }
    });
  };
});
