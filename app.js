const form = document.getElementById("audit-form");
const urlInput = document.getElementById("url-input");
const submitButton = document.getElementById("submit-button");
const submitSpinner = document.getElementById("submit-spinner");
const submitLabel = document.getElementById("submit-label");
const statusAlert = document.getElementById("status-alert");
const resultsShell = document.getElementById("results-shell");
const summaryCards = document.getElementById("summary-cards");
const verdictBlock = document.getElementById("verdict-block");
const googleBlock = document.getElementById("google-block");
const commerceBlock = document.getElementById("commerce-block");
const technicalBlock = document.getElementById("technical-block");
const crawlBlock = document.getElementById("crawl-block");
const warningsBlock = document.getElementById("warnings-block");
const auditMeta = document.getElementById("audit-meta");

const PROXY_ENDPOINT = "proxy.php";
const PAYMENT_PATTERNS = [
  { label: "PayPal", patterns: [/paypal/i] },
  { label: "Stripe", patterns: [/stripe/i] },
  { label: "Alma", patterns: [/\balma\b/i] },
  { label: "Klarna", patterns: [/klarna/i] },
  { label: "Apple Pay", patterns: [/apple[\s-]?pay/i] },
  { label: "Google Pay", patterns: [/google[\s-]?pay/i, /\bgpay\b/i] },
  { label: "Visa", patterns: [/\bvisa\b/i] },
  { label: "Mastercard", patterns: [/master ?card/i] },
  { label: "American Express", patterns: [/american express/i, /\bamex\b/i] },
  { label: "Carte Bancaire", patterns: [/\bcarte bancaire\b/i, /\bcb\b/i] }
];

let loadingTimer = null;
let loadingStart = 0;

form.addEventListener("submit", async (event) => {
  event.preventDefault();

  const normalizedUrl = normalizeUrl(urlInput.value);
  if (!normalizedUrl) {
    setStatus("danger", "URL invalide. Renseigne une URL complete ou un domaine valide.");
    return;
  }

  urlInput.value = normalizedUrl;
  setLoading(true);
  setStatus("info", "Analyse en cours...");

  try {
    const report = await buildAuditReport(normalizedUrl);
    renderReport(report);
    setStatus("success", "Analyse terminee. Premiere lecture disponible.");
  } catch (error) {
    console.error(error);
    resultsShell.classList.add("d-none");
    setStatus("danger", error.message || "Analyse impossible.");
  } finally {
    setLoading(false);
  }
});

async function buildAuditReport(url) {
  const [homepageResult, homepageTextResult] = await Promise.allSettled([
    fetchProxyText(url, "html"),
    fetchProxyText(`https://r.jina.ai/http://${url.replace(/^https?:\/\//, "")}`, "text", { soft: true })
  ]);

  const homepageHtml = homepageResult.status === "fulfilled" ? homepageResult.value : "";
  const homepageTextFallback = homepageTextResult.status === "fulfilled" ? homepageTextResult.value : "";
  if (!homepageHtml && !homepageTextFallback) {
    throw new Error("Impossible de recuperer la page d'accueil publique de la boutique. Le site bloque probablement les requetes automatiques (HTTP 403) ou ne repond pas.");
  }

  const dom = homepageHtml ? new DOMParser().parseFromString(homepageHtml, "text/html") : null;
  const homepageText = homepageHtml ? htmlToText(homepageHtml) : cleanText(homepageTextFallback);
  const homepageLinks = extractLinkObjects(dom, url);

  const [mobileResult, desktopResult, robotsResult, sitemapResult] = await Promise.allSettled([
    fetchPageSpeed(url, "mobile"),
    fetchPageSpeed(url, "desktop"),
    fetchProxyText(`${new URL(url).origin}/robots.txt`, "text", { soft: true }),
    fetchSitemapUrls(url)
  ]);

  const sitemapUrls = sitemapResult.status === "fulfilled" ? sitemapResult.value : [];
  const crawlTargets = selectCrawlTargets(homepageLinks, sitemapUrls, url);
  const crawledPages = await crawlPages(crawlTargets);

  const pages = [{ href: url, html: homepageHtml, text: homepageText, dom }, ...crawledPages];
  const google = {
    mobile: mobileResult.status === "fulfilled" ? mobileResult.value : null,
    desktop: desktopResult.status === "fulfilled" ? desktopResult.value : null
  };
  const warnings = collectWarnings({ mobileResult, desktopResult, homepageResult, robotsResult, sitemapResult, crawledPages });
  const signals = analyzeSignals({ url, dom, html: homepageHtml, text: homepageText, pages, homepageLinks, robotsText: robotsResult.status === "fulfilled" ? robotsResult.value : "" });
  const scores = computeScores(signals, google);

  return {
    url,
    generatedAt: new Date().toLocaleString("fr-FR"),
    crawledCount: pages.length,
    crawledPages: pages,
    google,
    warnings,
    signals,
    scores
  };
}

async function fetchPageSpeed(url, strategy) {
  const endpoint = new URL("https://www.googleapis.com/pagespeedonline/v5/runPagespeed");
  endpoint.searchParams.set("url", url);
  endpoint.searchParams.set("strategy", strategy);
  endpoint.searchParams.append("category", "performance");
  endpoint.searchParams.append("category", "accessibility");
  endpoint.searchParams.append("category", "best-practices");
  endpoint.searchParams.append("category", "seo");

  const payload = await fetchProxyJson(endpoint.toString(), "pagespeed", strategy, { soft: true });
  if (!payload) {
    return null;
  }
  const categories = payload.lighthouseResult?.categories || {};
  const audits = payload.lighthouseResult?.audits || {};

  return {
    performance: normalizeGoogleScore(categories.performance?.score),
    accessibility: normalizeGoogleScore(categories.accessibility?.score),
    bestPractices: normalizeGoogleScore(categories["best-practices"]?.score),
    seo: normalizeGoogleScore(categories.seo?.score),
    lcp: audits["largest-contentful-paint"]?.displayValue || "n/a",
    cls: audits["cumulative-layout-shift"]?.displayValue || "n/a",
    tbt: audits["total-blocking-time"]?.displayValue || "n/a"
  };
}

async function fetchSitemapUrls(url) {
  const origin = new URL(url).origin;
  const directSitemaps = [
    `${origin}/sitemap.xml`,
    `${origin}/sitemap_index.xml`
  ];

  for (const candidate of directSitemaps) {
    const xml = await fetchProxyText(candidate, "text", { soft: true });
    if (!xml) continue;

    const urls = parseSitemapUrls(xml, origin);
    if (urls.length) {
      return urls;
    }

    const childSitemaps = parseSitemapIndex(xml, origin);
    for (const child of childSitemaps.slice(0, 4)) {
      const childXml = await fetchProxyText(child, "text", { soft: true });
      if (!childXml) continue;
      const childUrls = parseSitemapUrls(childXml, origin);
      if (childUrls.length) {
        return childUrls;
      }
    }
  }

  return [];
}

async function fetchProxyJson(targetUrl, mode, strategy = "", options = {}) {
  const response = await fetch(buildProxyUrl(targetUrl, mode, strategy, options));
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error || `Erreur distante (${response.status}).`);
  }
  if (payload.missing) {
    return null;
  }
  return payload.data;
}

async function fetchProxyText(targetUrl, mode, options = {}) {
  const response = await fetch(buildProxyUrl(targetUrl, mode, "", options));
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error || `Erreur distante (${response.status}).`);
  }
  if (payload.missing) {
    return "";
  }
  return typeof payload.data === "string" ? payload.data : "";
}

function buildProxyUrl(targetUrl, mode, strategy = "", options = {}) {
  const endpoint = new URL(PROXY_ENDPOINT, window.location.href);
  endpoint.searchParams.set("mode", mode);
  endpoint.searchParams.set("url", targetUrl);
  if (strategy) {
    endpoint.searchParams.set("strategy", strategy);
  }
  if (options.soft) {
    endpoint.searchParams.set("soft", "1");
  }
  return endpoint.toString();
}

function selectCrawlTargets(homepageLinks, sitemapUrls, baseUrl) {
  const homepageCandidates = homepageLinks
    .filter((item) => sameOrigin(item.href, baseUrl))
    .map((item) => ({ href: item.href, source: "homepage", score: scoreUrl(item.href, item.text) }));

  const sitemapCandidates = sitemapUrls
    .filter((href) => sameOrigin(href, baseUrl))
    .map((href) => ({ href, source: "sitemap", score: scoreUrl(href, "") }));

  return uniqueByHref([...homepageCandidates, ...sitemapCandidates])
    .sort((a, b) => b.score - a.score)
    .slice(0, 8);
}

function scoreUrl(href, text) {
  const value = `${href} ${text}`.toLowerCase();
  let score = 0;
  if (/(product|produit|lit|bed|collection|shop|catalog|categorie|category)/i.test(value)) score += 4;
  if (/(contact|delivery|livraison|faq|help|payment|paiement|checkout|panier|cart|account|compte)/i.test(value)) score += 2;
  if (/(\.html|\/p\/|\/products?\/|\/collections?\/)/i.test(value)) score += 2;
  if (/blog|article|mentions|privacy|legal|politique|cookies/i.test(value)) score -= 3;
  return score;
}

async function crawlPages(targets) {
  const settled = await Promise.allSettled(targets.map(async (target) => {
    const html = await fetchProxyText(target.href, "html", { soft: true });
    if (!html) return null;
    return {
      href: target.href,
      html,
      text: htmlToText(html),
      dom: new DOMParser().parseFromString(html, "text/html"),
      source: target.source
    };
  }));

  return settled
    .filter((item) => item.status === "fulfilled" && item.value)
    .map((item) => item.value);
}

function analyzeSignals(context) {
  const combinedHtml = context.pages.map((page) => page.html).join("\n");
  const combinedText = context.pages.map((page) => page.text).join("\n");
  const paymentMethods = detectPaymentMethods(context.pages, combinedHtml, combinedText);
  const newsletter = detectNewsletterPopup(context.pages, combinedHtml, combinedText);
  const sitewide = detectSitewideSignals(context.pages, context.homepageLinks, context.robotsText);
  const technical = detectPrestaShopSignals(combinedHtml, context.homepageLinks);

  return {
    paymentMethods,
    newsletter,
    sitewide,
    technical
  };
}

function detectPaymentMethods(pages, html, text) {
  const haystack = `${html}\n${text}`;
  return PAYMENT_PATTERNS
    .map((method) => {
      const evidence = findPaymentEvidence(pages, haystack, method.patterns, method.label);
      return evidence ? { label: method.label, evidence } : null;
    })
    .filter(Boolean);
}

function detectNewsletterPopup(pages, html, text) {
  const patterns = [
    /newsletter/i,
    /inscri(?:ption|vez-vous)/i,
    /-10%/i,
    /code promo/i,
    /popup/i,
    /modal/i,
    /subscribe/i
  ];
  const evidence = findNewsletterEvidence(pages, `${html}\n${text}`, patterns);
  return {
    detected: Boolean(evidence),
    evidence: evidence || "Aucun signal fort de pop-up newsletter detecte dans l'echantillon."
  };
}

function detectSitewideSignals(pages, homepageLinks, robotsText) {
  const combinedText = pages.map((page) => page.text).join("\n");
  const categoryPages = pages.filter((page) => /(category|categorie|collection|shop|catalog|univers)/i.test(page.href));
  const productPages = pages.filter((page) => /(product|produit|lit|bed|\/p\/)/i.test(page.href));

  return {
    productPagesFound: productPages.length,
    categoryPagesFound: categoryPages.length,
    accountEntryVisible: homepageLinks.some((item) => /(account|compte|login|connexion|my-account)/i.test(item.href)),
    cartVisible: homepageLinks.some((item) => /(cart|panier)/i.test(item.href)),
    contactVisible: /contact|service client|customer service/i.test(combinedText),
    shippingVisible: /livraison|delivery|shipping/i.test(combinedText),
    returnsVisible: /retour|returns?|refund|remboursement/i.test(combinedText),
    faqVisible: /\bfaq\b|help center|centre d'aide/i.test(combinedText),
    reviewsVisible: /trustpilot|reviews?|avis clients?/i.test(combinedText),
    robotsMentionsSitemap: /sitemap:/i.test(robotsText || "")
  };
}

function detectPrestaShopSignals(html, homepageLinks) {
  const lower = html.toLowerCase();
  const linkText = homepageLinks.map((item) => item.href).join("\n").toLowerCase();
  const matches = [
    /prestashop/.test(lower),
    /ps_checkout|modules\/ps_|\/module\/ps_|\/modules\//.test(lower),
    /my-account|authentication/.test(linkText)
  ].filter(Boolean).length;

  return {
    platform: matches >= 2 ? "PrestaShop probable" : matches === 1 ? "PrestaShop possible" : "Non confirme",
    confidence: matches >= 2 ? "Forte" : matches === 1 ? "Moyenne" : "Faible"
  };
}

function computeScores(signals, google) {
  const businessChecks = [
    signals.sitewide.contactVisible,
    signals.sitewide.shippingVisible,
    signals.sitewide.returnsVisible,
    signals.sitewide.accountEntryVisible,
    signals.sitewide.cartVisible,
    signals.paymentMethods.length > 0,
    signals.newsletter.detected
  ];
  const businessScore = Math.round((businessChecks.filter(Boolean).length / businessChecks.length) * 100);

  return {
    businessScore,
    globalScore: typeof google.mobile?.performance === "number"
      ? Math.round((google.mobile.performance * 0.6) + (businessScore * 0.4))
      : null
  };
}

function collectWarnings(results) {
  const warnings = [];
  if (results.mobileResult.status === "rejected") warnings.push(results.mobileResult.reason?.message || "PageSpeed mobile indisponible.");
  if (results.desktopResult.status === "rejected") warnings.push(results.desktopResult.reason?.message || "PageSpeed desktop indisponible.");
  if (results.sitemapResult.status === "rejected") warnings.push("Sitemap indisponible ou inexploitable.");
  if (results.robotsResult.status === "rejected") warnings.push("robots.txt indisponible.");
  if (results.crawledPages && results.crawledPages.length === 0) warnings.push("Aucune page additionnelle exploitable n'a pu etre crawlee.");
  return unique(warnings.map((warning) => /Operation timed out/i.test(warning) ? "Certaines sources externes ont expire pendant la collecte." : warning));
}

function renderReport(report) {
  resultsShell.classList.remove("d-none");
  auditMeta.textContent = `${report.url} | ${report.generatedAt} | ${report.crawledCount} page(s) lues`;
  renderSummary(report);
  renderVerdict(report);
  renderGoogle(report);
  renderCommerce(report);
  renderTechnical(report);
  renderCrawl(report);
  renderWarnings(report);
}

function renderSummary(report) {
  const cards = [
    buildMetricCard("Sante du site", report.scores.globalScore === null ? "Indispo" : `${report.scores.globalScore}/100`, report.scores.globalScore === null ? "Depend de Google PageSpeed" : "Mix perf mobile + signaux business"),
    buildMetricCard("Perf mobile", typeof report.google.mobile?.performance === "number" ? `${report.google.mobile.performance}/100` : "Indispo", report.google.mobile ? `LCP ${report.google.mobile.lcp}` : "Google PageSpeed n'a pas repondu"),
    buildMetricCard("Score business", `${report.scores.businessScore}/100`, "Base sur contact, livraison, retours, compte, panier, paiements, newsletter"),
    buildMetricCard("Paiements detectes", String(report.signals.paymentMethods.length), report.signals.paymentMethods.length ? report.signals.paymentMethods.map((item) => item.label).join(", ") : "Aucun detecte"),
  ];

  summaryCards.innerHTML = cards.join("");
}

function renderVerdict(report) {
  const positives = [];
  const negatives = [];

  if (report.signals.technical.platform !== "Non confirme") positives.push(`${report.signals.technical.platform} (${report.signals.technical.confidence.toLowerCase()})`);
  if (report.signals.sitewide.shippingVisible) positives.push("La livraison est mentionnee publiquement");
  if (report.signals.sitewide.contactVisible) positives.push("Un point de contact est visible");
  if (report.signals.paymentMethods.length) positives.push(`Des moyens de paiement sont visibles: ${report.signals.paymentMethods.map((item) => item.label).join(", ")}`);
  if (report.signals.newsletter.detected) positives.push("Une logique de capture newsletter semble en place");
  if (report.crawledCount <= 1) negatives.push("Lecture limitee a la page d'accueil : les conclusions restent partielles");

  if (!report.signals.sitewide.cartVisible) negatives.push("Aucun acces panier clair repere sur la home");
  if (!report.signals.sitewide.accountEntryVisible) negatives.push("L'acces compte client n'est pas clair");
  if (!report.signals.sitewide.returnsVisible) negatives.push("La politique de retours ne ressort pas nettement");
  if (!report.signals.paymentMethods.length) negatives.push("Aucun moyen de paiement n'a ete confirme dans le crawl");

  verdictBlock.innerHTML = `
    <p class="mb-2"><strong>Lecture experte :</strong> ${buildExecutiveVerdict(report)}</p>
    ${renderList("Points positifs", positives.length ? positives : ["Peu de signaux forts confirmes sur ce premier passage."])}
    ${renderList("Points a verifier", negatives.length ? negatives : ["Pas de point bloquant majeur visible sur le perimetre public analyse."])}
  `;
}

function renderGoogle(report) {
  const mobile = report.google.mobile;
  const desktop = report.google.desktop;

  googleBlock.innerHTML = `
    ${renderList("Mobile", mobile ? [
      `Performance: ${mobile.performance}/100`,
      `Accessibilite: ${mobile.accessibility}/100`,
      `SEO: ${mobile.seo}/100`,
      `LCP: ${mobile.lcp}`,
      `CLS: ${mobile.cls}`,
      `TBT: ${mobile.tbt}`
    ] : ["Google PageSpeed mobile indisponible sur cette analyse."])}
    ${renderList("Desktop", desktop ? [
      `Performance: ${desktop.performance}/100`,
      `Accessibilite: ${desktop.accessibility}/100`,
      `SEO: ${desktop.seo}/100`
    ] : ["Google PageSpeed desktop indisponible sur cette analyse."])}
  `;
}

function renderCommerce(report) {
  const paymentLines = report.signals.paymentMethods.length
    ? report.signals.paymentMethods.map((item) => `${item.label}: ${item.evidence}`)
    : ["Aucun moyen de paiement detecte dans l'echantillon public."];

  commerceBlock.innerHTML = `
    ${renderList("Paiements", paymentLines)}
    ${renderList("Newsletter", [report.signals.newsletter.evidence])}
    ${renderList("Parcours public", [
      report.signals.sitewide.cartVisible ? "Acces panier visible" : "Acces panier non confirme",
      report.signals.sitewide.accountEntryVisible ? "Acces compte visible" : "Acces compte non confirme",
      report.signals.sitewide.shippingVisible ? "Livraison visible" : "Livraison peu visible",
      report.signals.sitewide.returnsVisible ? "Retours visibles" : "Retours peu visibles"
    ])}
  `;
}

function renderTechnical(report) {
  technicalBlock.innerHTML = `
    ${renderList("Structure", [
      `Plateforme: ${report.signals.technical.platform}`,
      `Confiance: ${report.signals.technical.confidence}`,
      report.signals.sitewide.categoryPagesFound ? `${report.signals.sitewide.categoryPagesFound} page(s) categorie reperees` : "Aucune page categorie claire reperee dans le crawl",
      report.signals.sitewide.productPagesFound ? `${report.signals.sitewide.productPagesFound} page(s) produit reperees` : "Aucune page produit claire reperee dans le crawl"
    ])}
    ${renderList("Signaux business sitewide", [
      report.signals.sitewide.contactVisible ? "Contact visible" : "Contact peu visible",
      report.signals.sitewide.faqVisible ? "FAQ / aide visible" : "FAQ / aide peu visible",
      report.signals.sitewide.reviewsVisible ? "Avis visibles" : "Avis peu visibles",
      report.signals.sitewide.robotsMentionsSitemap ? "robots.txt mentionne un sitemap" : "Aucun sitemap repere via robots.txt"
    ])}
  `;
}

function renderCrawl(report) {
  const lines = report.crawledPages.map((page) => `<li class="list-group-item"><a href="${escapeHtml(page.href)}" target="_blank" rel="noreferrer">${escapeHtml(page.href)}</a></li>`).join("");
  crawlBlock.innerHTML = lines
    ? `<ul class="list-group">${lines}</ul>`
    : `<p class="text-secondary mb-0">Aucune page additionnelle exploitable n'a ete chargee.</p>`;
}

function renderWarnings(report) {
  const warnings = report.warnings.length ? report.warnings : ["Aucune alerte majeure sur la collecte actuelle."];
  warningsBlock.innerHTML = renderList("Limites de cette passe", warnings);
}

function buildExecutiveVerdict(report) {
  if (report.scores.globalScore !== null && report.scores.globalScore >= 75) {
    return "la boutique donne une impression plutot saine sur son perimetre public, avec de bons fondamentaux visibles.";
  }
  if (report.scores.businessScore >= 55) {
    return "la boutique montre quelques bons signaux business, mais il reste plusieurs zones a confirmer avant un echange marchand.";
  }
  return "la boutique manque de signaux publics suffisamment nets; il faudra completer par une verification manuelle du parcours.";
}

function buildMetricCard(label, value, hint) {
  return `
    <div class="col-12 col-md-6 col-xl-3">
      <div class="border rounded-3 p-3 h-100 bg-light">
        <div class="text-secondary small mb-1">${escapeHtml(label)}</div>
        <div class="fs-3 fw-semibold">${escapeHtml(value)}</div>
        <div class="small text-secondary mt-2">${escapeHtml(hint)}</div>
      </div>
    </div>
  `;
}

function renderList(title, lines) {
  return `
    <div class="mb-3">
      <h3 class="h6 mb-2">${escapeHtml(title)}</h3>
      <ul class="list-group">
        ${lines.map((line) => `<li class="list-group-item">${escapeHtml(line)}</li>`).join("")}
      </ul>
    </div>
  `;
}

function setLoading(isLoading) {
  submitButton.disabled = isLoading;
  submitSpinner.classList.toggle("d-none", !isLoading);
  submitLabel.textContent = isLoading ? "Analyse en cours..." : "Analyser";

  if (isLoading) {
    loadingStart = Date.now();
    setStatus("info", "Analyse en cours... 0s");
    loadingTimer = window.setInterval(() => {
      const elapsed = Math.floor((Date.now() - loadingStart) / 1000);
      setStatus("info", `Analyse en cours... ${elapsed}s`);
    }, 1000);
  } else if (loadingTimer) {
    clearInterval(loadingTimer);
    loadingTimer = null;
  }
}

function setStatus(tone, message) {
  statusAlert.className = `alert alert-${tone} mt-3 mb-0`;
  statusAlert.textContent = message;
}

function normalizeUrl(input) {
  try {
    const value = input.trim();
    const candidate = /^https?:\/\//i.test(value) ? value : `https://${value}`;
    return new URL(candidate).toString();
  } catch (error) {
    return null;
  }
}

function extractLinkObjects(dom, baseUrl) {
  if (!dom) return [];
  return Array.from(dom.querySelectorAll("a[href]"))
    .map((anchor) => ({
      href: makeAbsoluteUrl(anchor.getAttribute("href") || "", baseUrl),
      text: cleanText(anchor.textContent || "")
    }))
    .filter((item) => /^https?:\/\//i.test(item.href));
}

function parseSitemapUrls(xml, baseUrl) {
  if (!xml || !/<urlset/i.test(xml)) return [];
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  return unique(
    Array.from(doc.querySelectorAll("url > loc"))
      .map((node) => makeAbsoluteUrl(cleanText(node.textContent || ""), baseUrl))
      .filter((href) => /^https?:\/\//i.test(href))
  );
}

function parseSitemapIndex(xml, baseUrl) {
  if (!xml || !/<sitemapindex/i.test(xml)) return [];
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  return unique(
    Array.from(doc.querySelectorAll("sitemap > loc"))
      .map((node) => makeAbsoluteUrl(cleanText(node.textContent || ""), baseUrl))
      .filter((href) => /^https?:\/\//i.test(href))
  );
}

function findEvidence(source, patterns) {
  const cleaned = cleanText(source.replace(/\s+/g, " "));
  for (const pattern of patterns) {
    const match = cleaned.match(pattern);
    if (match?.index !== undefined) {
      const start = Math.max(0, match.index - 60);
      const end = Math.min(cleaned.length, match.index + match[0].length + 60);
      return truncate(cleaned.slice(start, end), 140);
    }
  }
  return "";
}

function htmlToText(html) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  return cleanText(doc.body?.textContent || "");
}

function sameOrigin(candidate, baseUrl) {
  try {
    return new URL(candidate).origin === new URL(baseUrl).origin;
  } catch (error) {
    return false;
  }
}

function makeAbsoluteUrl(href, baseUrl) {
  try {
    return new URL(href, baseUrl).toString();
  } catch (error) {
    return "";
  }
}

function normalizeGoogleScore(value) {
  return typeof value === "number" ? Math.round(value * 100) : null;
}

function unique(values) {
  return Array.from(new Set(values));
}

function uniqueByHref(items) {
  const seen = new Set();
  return items.filter((item) => {
    if (!item.href || seen.has(item.href)) return false;
    seen.add(item.href);
    return true;
  });
}

function cleanText(value) {
  return String(value).replace(/\s+/g, " ").trim();
}

function truncate(value, max) {
  return value.length > max ? `${value.slice(0, max - 1)}...` : value;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function findPaymentEvidence(pages, haystack, patterns, label) {
  for (const page of pages) {
    const doc = page.dom;
    if (!doc) continue;
    const paymentNode = Array.from(doc.querySelectorAll("img, a, span, div"))
      .find((node) => {
        const attrs = [
          node.getAttribute?.("src") || "",
          node.getAttribute?.("data-src") || "",
          node.getAttribute?.("alt") || "",
          node.getAttribute?.("title") || "",
          node.getAttribute?.("aria-label") || "",
          node.textContent || ""
        ].join(" ");
        return patterns.some((pattern) => pattern.test(attrs));
      });

    if (paymentNode) {
      return `${label} visible sur ${stripOrigin(page.href)}`;
    }
  }

  const fallback = findEvidence(haystack, patterns);
  return fallback ? `${label} mentionne dans le contenu public` : "";
}

function findNewsletterEvidence(pages, haystack, patterns) {
  for (const page of pages) {
    const doc = page.dom;
    if (!doc) continue;
    const node = Array.from(doc.querySelectorAll("form, .modal, .popup, [class*='newsletter'], [id*='newsletter']"))
      .find((element) => patterns.some((pattern) => pattern.test(element.textContent || element.getAttribute?.("class") || "")));
    if (node) {
      return `Signal newsletter visible sur ${stripOrigin(page.href)}`;
    }
  }

  return findEvidence(haystack, patterns);
}

function stripOrigin(url) {
  try {
    const parsed = new URL(url);
    return parsed.pathname || parsed.origin;
  } catch (error) {
    return url;
  }
}

