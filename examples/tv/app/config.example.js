// Copy this file to config.js (same directory) and set serverUrl to
// your LAN media server before packaging the .wgt:
//
//   cp config.example.js config.js
//
// config.js is gitignored so your home network address never lands in
// a commit. serverUrl is the base URL of server/wavec_tv_server.py
// running on an always-on host on the same LAN as the TV -- use that
// host's LAN IP (a static IP or DHCP reservation is strongly
// recommended; if the IP changes you must repackage and reinstall).
window.WAVEC_TV_CONFIG = {
  serverUrl: 'http://YOUR_MEDIA_SERVER_HOST:8777'
};
