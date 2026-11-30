// OAuth callbacks carry live one-time auth codes/tokens in the query string.
// Keeping the page but dropping those params is what keeps them out of
// history and omnibox suggestions.
//
// The query is rebuilt through URLSearchParams rather than with a regex over
// the raw string: removing a parameter by text substitution leaves the joins
// broken (?state=Y&code=X&foo=Z -> ?state=Y?foo=Z), while a parsed rebuild is
// always a valid URL. Keys are matched case-insensitively, like the regex it
// replaces.
const SENSITIVE_PARAMS = [
  'code',
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'session_state'
];
const SENSITIVE_SET = new Set(SENSITIVE_PARAMS);

const scrubUrl = (input) => {
  let url;
  try { url = new URL(input); } catch { return input; }
  if (!url.search) return input;
  const params = new URLSearchParams(url.search);
  let dropped = false;
  for (const key of [...params.keys()]) {
    if (SENSITIVE_SET.has(key.toLowerCase())) {
      params.delete(key);
      dropped = true;
    }
  }
  if (!dropped) return input;
  url.search = params.toString();
  return url.toString();
};

module.exports = { scrubUrl, SENSITIVE_PARAMS };
