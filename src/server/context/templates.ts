import { CONTEXT_DOC_TITLES, type ContextDocSlug } from "@/shared/types";

/** One-line guidance shown as an HTML comment in each fresh template (never fabricated facts). */
const GUIDANCE: Record<ContextDocSlug, string> = {
  "about-me": "Who you are: background, where you live, what you do, the basics an advisor should know.",
  personality: "How you tend to think, feel and act: communication style, decision style, risk tolerance, stress response, strengths, recurring blind spots. Personality frameworks here are lenses, not diagnoses.",
  values: "What matters most to you, and what you will not compromise on.",
  career: "Your work: role, history, what you like and dislike, where you want your career to go, constraints.",
  business: "Ventures, side projects or a company: stage, runway, partners, bets, risks.",
  goals: "What you are trying to achieve (near and long term) and why.",
  health: "Health background, conditions, energy, sleep, anything an advisor should keep in mind. General information only — this is not medical advice.",
  fitness: "Training, sports, routines, body goals, injuries.",
  finances: "Income, savings, obligations, risk appetite, money goals and worries.",
  relationships: "Partner, close friends, important people, the dynamics you want help thinking about.",
  family: "Family members, history, responsibilities and tensions.",
  habits: "Habits you keep, want to build, or want to break — and what triggers them.",
  productivity: "How you work best: tools, rhythms, distractions, planning style.",
  learning: "What you are learning or want to learn, and how you learn best.",
  philosophy: "Your worldview and the ideas you live by or wrestle with.",
  spirituality: "Spiritual or existential beliefs and practices, if any.",
  aspirations: "The life you are aiming at in 5–20 years.",
  "current-challenges": "What is hard right now: problems, pressures, open questions.",
  preferences: "How you want advice delivered (direct vs gentle, concise vs detailed, challenge vs reassure…). The advice-style section below is managed by the Settings controls; you can edit anything else freely.",
  "decision-principles":
    "How you like to make decisions: rules of thumb, risk appetite, what you weigh first. Advisors should point out when one of these principles conflicts with evidence or with another of your stated values, rather than simply reinforcing it.",
};

export function templateFor(slug: ContextDocSlug): string {
  return `# ${CONTEXT_DOC_TITLES[slug]}\n\n<!-- ${GUIDANCE[slug]} Write in your own words; delete this comment any time. Project Wellbeing only reads this file when relevant questions come up. -->\n`;
}

export function stripComments(md: string): string {
  return md.replace(/<!--[\s\S]*?-->/g, "");
}

/** True when a document holds no user content (only headings / comments / whitespace). */
export function isTemplateOnly(md: string): boolean {
  const body = stripComments(md)
    .split("\n")
    .filter((l) => !/^\s*#{1,6}\s/.test(l))
    .join("\n")
    .replace(/\s+/g, "");
  return body.length < 5;
}

export function normalizeContent(md: string): string {
  return md.replace(/\r\n/g, "\n").replace(/\s+$/g, "") + "\n";
}

export interface Section {
  position: number;
  heading: string | null;
  content: string;
}

/** Split a document into retrievable sections by Markdown headings (long sections are split by paragraph). */
export function splitSections(md: string, title: string): Section[] {
  const lines = stripComments(normalizeContent(md)).split("\n");
  const raw: Array<{ heading: string | null; body: string[] }> = [];
  let cur: { heading: string | null; body: string[] } = { heading: null, body: [] };
  for (const line of lines) {
    const m = line.match(/^(#{1,4})\s+(.*)$/);
    if (m) {
      if (cur.body.join("").trim() || cur.heading) raw.push(cur);
      cur = { heading: m[2].trim(), body: [] };
    } else cur.body.push(line);
  }
  raw.push(cur);
  const out: Section[] = [];
  for (const r of raw) {
    const body = r.body.join("\n").trim();
    if (body.length < 8) continue;
    const parts: string[] = [];
    if (body.length <= 1800) parts.push(body);
    else {
      let buf = "";
      for (const para of body.split(/\n{2,}|\n(?=- )/)) {
        if (buf.length + para.length > 1500 && buf) {
          parts.push(buf.trim());
          buf = "";
        }
        buf += para + "\n";
      }
      if (buf.trim()) parts.push(buf.trim());
    }
    for (const p of parts) out.push({ position: out.length, heading: r.heading && r.heading !== title ? r.heading : r.heading, content: p });
  }
  return out;
}
