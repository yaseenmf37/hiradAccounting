(function () {
  function normalizeAssetUrl(rawUrl, baseUrl, allowedOrigin) {
    if (typeof rawUrl !== "string" || rawUrl.trim() === "") return null;
    const trimmed = rawUrl.trim();
    if (
      trimmed.startsWith("data:") ||
      trimmed.startsWith("blob:") ||
      trimmed.startsWith("javascript:")
    ) {
      return null;
    }
    if (trimmed.startsWith("static/chunks/") || trimmed.startsWith("static/media/")) {
      return normalizeAssetUrl(
        `/_next/${trimmed}`,
        baseUrl,
        allowedOrigin,
      );
    }
    try {
      const url = new URL(trimmed, baseUrl);
      if (
        url.origin !== allowedOrigin ||
        (url.protocol !== "http:" && url.protocol !== "https:")
      ) {
        return null;
      }
      url.hash = "";
      return `${url.pathname}${url.search}`;
    } catch {
      return null;
    }
  }

  function uniqueAssetUrls(urls) {
    return [...new Set(urls.filter((url) => typeof url === "string" && url !== ""))];
  }

  function extractHtmlAssetUrls(markup, baseUrl, allowedOrigin) {
    if (typeof markup !== "string") return [];
    const urls = [];
    const attributePattern = /\b(?:src|href)\s*=\s*(["'])([^"']+)\1/gi;
    let match;
    while ((match = attributePattern.exec(markup))) {
      const url = normalizeAssetUrl(match[2], baseUrl, allowedOrigin);
      if (
        url &&
        (url.startsWith("/_next/static/") ||
          url.endsWith(".css") ||
          url.endsWith(".js"))
      ) {
        urls.push(url);
      }
    }
    const inlineStaticPattern =
      /\/_next\/static\/[^\s"'`<>]+?\.(?:js|css|woff2|svg|png|jpg|jpeg|webp)/gi;
    let staticMatch;
    while ((staticMatch = inlineStaticPattern.exec(markup))) {
      const url = normalizeAssetUrl(
        staticMatch[0],
        baseUrl,
        allowedOrigin,
      );
      if (url) urls.push(url);
    }
    return uniqueAssetUrls(urls);
  }

  function extractCssAssetUrls(css, baseUrl, allowedOrigin) {
    if (typeof css !== "string") return [];
    const urls = [];
    const urlPattern = /url\(\s*(["']?)([^)"'\s]+)\1\s*\)/gi;
    let match;
    while ((match = urlPattern.exec(css))) {
      const url = normalizeAssetUrl(match[2], baseUrl, allowedOrigin);
      if (url) urls.push(url);
    }
    return uniqueAssetUrls(urls);
  }

  function extractJsAssetUrls(js, baseUrl, allowedOrigin) {
    if (typeof js !== "string") return [];
    const urls = [];
    const staticPattern =
      /(?:\/?_next\/static\/[^\s"'`<>]+?\.(?:js|css)|static\/(?:chunks|media)\/[^\s"'`<>]+?\.(?:js|css|woff2))/gi;
    let match;
    while ((match = staticPattern.exec(js))) {
      const raw = match[0];
      const url = normalizeAssetUrl(raw, baseUrl, allowedOrigin);
      if (url) urls.push(url);
    }
    return uniqueAssetUrls(urls);
  }

  globalThis.HiradOfflineAssetDiscovery = {
    normalizeAssetUrl,
    uniqueAssetUrls,
    extractHtmlAssetUrls,
    extractCssAssetUrls,
    extractJsAssetUrls,
  };
})();
