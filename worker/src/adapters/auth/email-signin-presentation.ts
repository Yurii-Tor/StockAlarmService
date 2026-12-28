function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]!);
}

/** Shared renderer for the real email and the sanitized local visual preview. */
export function renderEmailSignInHtml(code: string, link: string, expiry: string): string {
  const safeCode = escapeHtml(code);
  const safeLink = escapeHtml(link);
  const safeExpiry = escapeHtml(expiry);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light"><title>Your StockAlarm sign-in code</title></head>
<body style="margin:0;padding:0;background-color:#f3f6fa;color:#17212b;font-family:Arial,Helvetica,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:collapse;background-color:#f3f6fa;">
    <tr><td align="center" style="padding:24px 12px;">
      <table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:560px;border-collapse:separate;border-spacing:0;background-color:#ffffff;border:1px solid #d9e1ea;border-radius:16px;">
        <tr><td style="padding:28px 20px 24px;">
          <h1 style="margin:0 0 12px;font-size:22px;line-height:1.3;font-weight:700;color:#17212b;">Your StockAlarm sign-in code</h1>
          <p style="margin:0 0 18px;font-size:15px;line-height:1.55;color:#394957;">Use this code in the StockAlarm window where you requested it to stay in that app and browser.</p>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:separate;border-spacing:0;background-color:#eaf2ff;border:1px solid #b7d0f8;border-radius:12px;">
            <tr><td align="center" style="padding:20px 8px;text-align:center;">
              <span style="display:inline-block;max-width:100%;font-family:Consolas,'Courier New',monospace;font-size:38px;line-height:1.2;font-weight:700;letter-spacing:0.10em;color:#174a91;text-align:center;white-space:nowrap;user-select:all;-webkit-user-select:all;">${safeCode}</span>
            </td></tr>
          </table>
          <p style="margin:20px 0 8px;font-size:15px;line-height:1.5;color:#394957;">Or open this sign-in link and tap Continue:</p>
          <p style="margin:0 0 18px;"><a href="${safeLink}" style="display:inline-block;box-sizing:border-box;max-width:100%;overflow-wrap:anywhere;color:#174a91;font-size:15px;line-height:1.5;text-decoration:underline;">Continue to StockAlarm</a></p>
          <p style="margin:0 0 10px;font-size:13px;line-height:1.55;color:#52616f;">Both options expire at ${safeExpiry} (15 minutes after this request).</p>
          <p style="margin:0 0 10px;font-size:13px;line-height:1.55;color:#52616f;">Only the latest sign-in email works; requesting another replaces the earlier code and link.</p>
          <p style="margin:0;font-size:13px;line-height:1.55;color:#52616f;">If you did not request this email, you can ignore it.</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
}
