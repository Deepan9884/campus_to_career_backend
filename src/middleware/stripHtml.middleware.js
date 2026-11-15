// Defence-in-depth for free-text fields that are later rendered (profile, feedback, events):
// remove HTML tags and inline-handler/javascript: payloads on write. Plain text is untouched.
function stripHtml(value) {
  if (typeof value !== "string") return value;
  return value
    .replace(/<\s*(script|style)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, "")
    .replace(/<[^>]*>?/g, "")
    .replace(/\bon[a-z]+\s*=\s*/gi, "")
    .replace(/javascript\s*:/gi, "")
    .trim();
}

function stripHtmlBody(fields) {
  return (req, _res, next) => {
    const b = req.body;
    if (b && typeof b === "object") {
      for (const f of fields) {
        if (typeof b[f] === "string") b[f] = stripHtml(b[f]);
      }
      if (b.profile && typeof b.profile === "object") {
        for (const f of fields) {
          if (typeof b.profile[f] === "string") b.profile[f] = stripHtml(b.profile[f]);
        }
      }
    }
    next();
  };
}

module.exports = { stripHtml, stripHtmlBody };
