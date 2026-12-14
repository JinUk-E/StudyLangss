// Asks the Google loader to fill every ad unit on the page. It lives in its own file because the page policy blocks inline script; it is only linked when ads are switched on.
for (const unit of document.querySelectorAll('ins.adsbygoogle')) {
  try { (window.adsbygoogle = window.adsbygoogle || []).push({}); } catch { /* an ad blocker or a failed loader leaves the slot empty */ }
}
