const key = "mekAccountId";
const primary = "primary";
let accountId = primary;
try { accountId = sessionStorage.getItem(key) || primary; }
catch { /* The default account is available in memory. */ }

export function selectedAccountId() {
  return accountId;
}

export function selectAccount(id) {
  accountId = id || primary;
  try { sessionStorage.setItem(key, accountId); }
  catch { /* The current panel can still switch accounts. */ }
}

export function resolveSelectedAccount(accounts) {
  const selected = accounts.find(account => account.id === accountId) ||
    accounts.find(account => account.isPrimary || account.id === primary) || accounts[0];
  selectAccount(selected?.id);
  return selected;
}

export function accountCaption(account) {
  const { code, name } = account || {};
  return code && code !== name ? [code, name].filter(Boolean).join(" · ") : name || "";
}

export function renderAccountSelect(select, accounts) {
  resolveSelectedAccount(accounts);
  select.replaceChildren(...accounts.map(account => {
    const option = document.createElement("option");
    option.value = account.id;
    option.textContent = account.name;
    return option;
  }));
  select.value = accountId;
  select.disabled = !accounts.length;
}

export function accountHeaders(path) {
  if (!path.startsWith("/api/") || path === "/api/status" ||
      path === "/api/admin/verify" || path.startsWith("/api/admin/accounts")) return {};
  return { "X-MEK-Account": accountId };
}
