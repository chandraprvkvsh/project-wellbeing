import type { SourceTier } from "@/server/research/types";

/**
 * Transparent source-quality heuristics. Domain/tier → base score, then small penalties/bonuses from URL shape.
 * These are heuristics (not truth): the score is reported with its reasons so the model and the user can see why.
 */

export function normalizeUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.hash = "";
    for (const k of [...u.searchParams.keys()]) if (/^(utm_|fbclid|gclid|mc_|ref$|ref_src|igshid|source$)/i.test(k)) u.searchParams.delete(k);
    u.searchParams.sort();
    const host = u.hostname.toLowerCase().replace(/^www\./, "").replace(/^m\./, "");
    const path = u.pathname.replace(/\/+$/, "") || "";
    const q = u.searchParams.toString();
    return `${host}${path}${q ? `?${q}` : ""}`;
  } catch {
    return raw.trim().toLowerCase();
  }
}

export function domainOf(raw: string): string {
  try {
    return new URL(raw).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return raw;
  }
}

const hostMatches = (host: string, list: string[]) => list.some((d) => host === d || host.endsWith(`.${d}`));

const PRIMARY = ["who.int", "nhs.uk", "nice.org.uk", "medlineplus.gov", "un.org", "worldbank.org", "imf.org", "oecd.org", "sec.gov", "federalreserve.gov", "fred.stlouisfed.org", "bls.gov", "census.gov", "irs.gov", "europa.eu", "ecb.europa.eu", "bis.org", "nasa.gov", "cdc.gov", "fda.gov", "ons.gov.uk", "gov.uk"];
const ACADEMIC = ["nih.gov", "ncbi.nlm.nih.gov", "pubmed.ncbi.nlm.nih.gov", "arxiv.org", "nature.com", "science.org", "sciencedirect.com", "springer.com", "link.springer.com", "wiley.com", "onlinelibrary.wiley.com", "jstor.org", "plos.org", "nber.org", "ssrn.com", "thelancet.com", "bmj.com", "cell.com", "acm.org", "ieee.org", "doi.org", "tandfonline.com", "sagepub.com", "apa.org", "hbs.edu", "semanticscholar.org", "openalex.org", "cochranelibrary.com"];
const REPUTABLE = ["reuters.com", "apnews.com", "bbc.com", "bbc.co.uk", "ft.com", "wsj.com", "nytimes.com", "economist.com", "bloomberg.com", "washingtonpost.com", "theguardian.com", "npr.org", "cnbc.com", "axios.com", "hbr.org", "mckinsey.com", "brookings.edu", "pewresearch.org", "gallup.com", "pitchbook.com", "crunchbase.com", "cbinsights.com", "statista.com", "techcrunch.com", "theinformation.com", "forbes.com", "fortune.com", "wired.com", "arstechnica.com", "nielsen.com", "gartner.com", "deloitte.com", "pwc.com", "bain.com", "bcg.com", "kff.org", "mayoclinic.org", "clevelandclinic.org", "hopkinsmedicine.org", "healthline.com"];
const COMMUNITY = ["reddit.com", "quora.com", "stackexchange.com", "stackoverflow.com", "news.ycombinator.com", "x.com", "twitter.com", "facebook.com", "linkedin.com", "youtube.com", "tiktok.com", "instagram.com", "pinterest.com", "discord.com", "producthunt.com"];
const BLOG = ["medium.com", "substack.com", "blogspot.com", "wordpress.com", "tumblr.com", "ghost.io", "hashnode.dev", "dev.to", "notion.site", "beehiiv.com", "hubspot.com", "ycombinator.com"];
const FARM_HINTS = /(top-?\d+|best-\w+-(of|for)|\d+-best|ultimate-guide|sponsored|advertorial|coupon|promo-code|review-roundup)/i;
const FARM_TLDS = /\.(xyz|top|click|loan|win|bid|work|info|buzz|icu|vip)$/i;

const BASE: Record<SourceTier, number> = { primary: 0.95, academic: 0.9, reputable: 0.75, reference: 0.55, company: 0.6, blog: 0.4, community: 0.35, content_farm: 0.15, unknown: 0.5 };

export interface QualityAssessment {
  tier: SourceTier;
  quality: number;
  reasons: string[];
}

export function assessSource(url: string, title = ""): QualityAssessment {
  const host = domainOf(url);
  const path = (() => {
    try {
      return new URL(url).pathname;
    } catch {
      return "";
    }
  })();
  const reasons: string[] = [];
  let tier: SourceTier = "unknown";

  // Academic list first: research arms of governments (nih.gov, pmc, pubmed) are peer-reviewed literature, not
  // generic "official" pages, even though they end in .gov.
  if (hostMatches(host, ACADEMIC) || /\.edu(\.[a-z]{2})?$/.test(host) || /\.ac\.[a-z]{2}$/.test(host)) {
    tier = "academic";
    reasons.push("academic / peer-reviewed / research institution");
  } else if (hostMatches(host, PRIMARY) || /\.gov(\.[a-z]{2})?$/.test(host) || /\.mil$/.test(host) || /\.int$/.test(host)) {
    tier = "primary";
    reasons.push("official / government / intergovernmental source");
  } else if (hostMatches(host, REPUTABLE)) {
    tier = "reputable";
    reasons.push("established news, research or industry publisher");
  } else if (hostMatches(host, ["wikipedia.org", "britannica.com"])) {
    tier = "reference";
    reasons.push("general reference (good for orientation, not primary evidence)");
  } else if (hostMatches(host, COMMUNITY)) {
    tier = "community";
    reasons.push("user-generated / social content");
  } else if (hostMatches(host, BLOG)) {
    tier = "blog";
    reasons.push("self-published blog platform or marketing content");
  } else if (/^(docs|developer|developers|support|help|api|engineering|investors?|ir|newsroom|press)\./.test(host) || host === "github.com" || host.endsWith(".github.io")) {
    tier = "company";
    reasons.push("vendor/project documentation or company communication (authoritative about itself only)");
  } else if (FARM_TLDS.test(host)) {
    tier = "content_farm";
    reasons.push("low-trust top-level domain");
  }

  let quality = BASE[tier];
  if (FARM_HINTS.test(path) || FARM_HINTS.test(title)) {
    quality -= 0.15;
    reasons.push("listicle / SEO / sponsored URL pattern (−0.15)");
    if (tier === "unknown") tier = "content_farm";
  }
  if (/\/(press-release|prnewswire|businesswire|globenewswire)/i.test(url) || /prnewswire|businesswire|globenewswire/.test(host)) {
    quality -= 0.15;
    reasons.push("press release — self-reported (−0.15)");
  }
  if (/\/(opinion|blog|sponsored|contributor|sites\/[^/]+)\//i.test(path) && tier === "reputable") {
    quality -= 0.1;
    reasons.push("opinion / contributor section of a publisher (−0.1)");
  }
  if (tier === "unknown") reasons.push("unrecognised domain — neutral score");
  return { tier, quality: Math.max(0.05, Math.min(1, Math.round(quality * 100) / 100)), reasons };
}

// ---- recency ------------------------------------------------------------------------------------------------------
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Best-effort publication date from URL path, title or snippet. Returns an ISO date (YYYY-MM-DD) or null. */
export function extractDate(url: string, ...texts: Array<string | undefined>): string | null {
  const fromUrl = url.match(/\/(20\d{2})[/-](0?[1-9]|1[0-2])(?:[/-](0?[1-9]|[12]\d|3[01]))?(?:\/|$|[^0-9])/);
  if (fromUrl) return `${fromUrl[1]}-${fromUrl[2].padStart(2, "0")}-${(fromUrl[3] ?? "01").padStart(2, "0")}`;
  const hay = texts.filter(Boolean).join(" ");
  const iso = hay.match(/\b(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const dmy = hay.match(/\b(\d{1,2})\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?,?\s+(20\d{2})\b/i);
  if (dmy) return `${dmy[3]}-${String(MONTHS.indexOf(dmy[2].toLowerCase()) + 1).padStart(2, "0")}-${dmy[1].padStart(2, "0")}`;
  const mdy = hay.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(?:(\d{1,2}),?\s+)?(20\d{2})\b/i);
  if (mdy) return `${mdy[3]}-${String(MONTHS.indexOf(mdy[1].toLowerCase()) + 1).padStart(2, "0")}-${(mdy[2] ?? "01").padStart(2, "0")}`;
  return null;
}

/** 1.0 = today, ~0.37 after a year, floor 0.05. null when the date is unknown. */
export function recencyScore(date: string | null, asOf: Date): number | null {
  if (!date) return null;
  const t = Date.parse(date);
  if (Number.isNaN(t)) return null;
  const ageDays = Math.max(0, (asOf.getTime() - t) / 86_400_000);
  return Math.max(0.05, Math.round(Math.exp(-ageDays / 365) * 100) / 100);
}

export function ageDays(date: string | null, asOf: Date): number | null {
  if (!date) return null;
  const t = Date.parse(date);
  return Number.isNaN(t) ? null : Math.max(0, Math.round((asOf.getTime() - t) / 86_400_000));
}

/** Coerces "2026", "2026-06" or "2026-06-30" (anything else → null) to a full ISO date; a bare year means mid-year. */
export function coerceIsoDate(v: string | null | undefined): string | null {
  if (!v) return null;
  const m = v.trim().match(/^(20\d{2})(?:-(0[1-9]|1[0-2]))?(?:-(0[1-9]|[12]\d|3[01]))?$/);
  if (!m) return null;
  return `${m[1]}-${m[2] ?? "07"}-${m[3] ?? (m[2] ? "15" : "01")}`;
}
