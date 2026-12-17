// The guest is a portable document. Only the local, packaged application is embedded.
async function digest(text) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return 'sha256-' + btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

export async function guestDocument(js, css, notices) {
  const script = js.replace(/\r\n?/g, '\n').replace(/<\/script/gi, '<\\/script');
  const styles = css.replace(/\r\n?/g, '\n').replace(/<\/style/gi, '<\\/style');
  const safeNotices = notices.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta name="airbridge-invite" content="">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src '${await digest(script)}'; style-src '${await digest(styles)}'; img-src data: blob:; media-src blob:; base-uri 'none'; form-action 'none'">
<title>AirBridge Guest</title>
<style>${styles}</style>
</head>
<body><div id="root"></div><pre hidden>${safeNotices}</pre><script>${script}</script></body>
</html>`;
}

export async function exportGuest(offer = '') {
  if (offer && !/^AB2\.[a-zA-Z0-9_-]+$/.test(offer)) throw Error('Invalid invite');
  const template = globalThis.airbridgeGuestPage;
  if (!template) throw Error('The packaged guest page is missing. Reinstall AirBridge and try again.');
  const page = template.replace('name="airbridge-invite" content=""',
    'name="airbridge-invite" content="' + offer + '"');
  const data = new Blob([page], {type:'text/html;charset=utf-8'});
  const link = document.createElement('a');
  link.href = URL.createObjectURL(data);
  link.download = offer ? 'AirBridge-Invitation.html' : 'AirBridge-Guest.html';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}
