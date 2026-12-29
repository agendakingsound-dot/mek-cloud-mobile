export function normalizeMessageCta(value) {
  if (typeof value?.title !== "string" || typeof value.url !== "string") return null;
  const title = value.title.trim();
  const url = value.url.trim();
  if (!title || title.length > 60 || /[\r\n\p{Cc}]/u.test(title) ||
      url.length > 2048 || !/^https:\/\//i.test(url) || /[\s\\\p{Cc}]/u.test(url)) return null;
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password || parsed.href.length > 2048) return null;
    return { title, url: parsed.href };
  } catch {
    return null;
  }
}

export function messageWithCta(text, cta) {
  const body = text.trim();
  if (!cta) return body;
  const link = cta.title + ": " + cta.url;
  return !body || body === link ? link : body.endsWith("\n" + link) ? body : body + "\n\n" + link;
}
