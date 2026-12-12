// The live tests isolate their temporary model sessions from the operator's
// own servers. Production sessions inherit the operator's Codex settings.
function codexConfigValue(value) {
  if (Array.isArray(value)) return value.map(codexConfigValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== null && entry !== undefined)
      .map(([key, entry]) => [key, codexConfigValue(entry)]));
  }
  return value;
}

function disableMcpServers(items = {}) {
  return Object.fromEntries(Object.keys(items).map((name) => [name, { command: "__test_disabled__", enabled: false }]));
}

module.exports = { codexConfigValue, disableMcpServers };
