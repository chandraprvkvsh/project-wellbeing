/**
 * Safe arithmetic evaluator — a hand-written recursive-descent parser. NO eval / Function / identifiers beyond a
 * fixed whitelist of constants and pure math functions. Bounded input length and nesting depth.
 *
 * grammar:  expr   := term (('+'|'-') term)*
 *           term   := unary (('*'|'/'|'%') unary)*
 *           unary  := ('-'|'+') unary | power
 *           power  := postfix ('^' unary)?          (right associative)
 *           postfix:= primary '%'?                   (25% → 0.25)
 *           primary:= number | const | func '(' args ')' | '(' expr ')'
 */
export class CalcError extends Error {}

const MAX_LEN = 300;
const MAX_DEPTH = 40;
const CONSTS: Record<string, number> = { pi: Math.PI, e: Math.E };
const FUNCS: Record<string, { arity: [number, number]; fn: (...a: number[]) => number }> = {
  sqrt: { arity: [1, 1], fn: Math.sqrt },
  abs: { arity: [1, 1], fn: Math.abs },
  round: { arity: [1, 2], fn: (x, d = 0) => Math.round(x * 10 ** d) / 10 ** d },
  floor: { arity: [1, 1], fn: Math.floor },
  ceil: { arity: [1, 1], fn: Math.ceil },
  ln: { arity: [1, 1], fn: Math.log },
  log: { arity: [1, 2], fn: (x, b = 10) => Math.log(x) / Math.log(b) },
  exp: { arity: [1, 1], fn: Math.exp },
  min: { arity: [1, 8], fn: Math.min },
  max: { arity: [1, 8], fn: Math.max },
  pow: { arity: [2, 2], fn: Math.pow },
};

type Tok = { t: "num"; v: number } | { t: "id"; v: string } | { t: "op"; v: string };

function tokenize(src: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (/[0-9.]/.test(c)) {
      const m = /^(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i));
      if (!m) throw new CalcError(`Bad number at position ${i}`);
      toks.push({ t: "num", v: Number(m[0].replace(/,/g, "")) });
      i += m[0].length;
    } else if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i))!;
      toks.push({ t: "id", v: m[0].toLowerCase() });
      i += m[0].length;
    } else if ("+-*/%^(),".includes(c)) {
      toks.push({ t: "op", v: c });
      i++;
    } else if (c === "×") { toks.push({ t: "op", v: "*" }); i++; }
    else if (c === "÷") { toks.push({ t: "op", v: "/" }); i++; }
    else throw new CalcError(`Unsupported character "${c}"`);
  }
  return toks;
}

export function calculate(expression: string): number {
  if (expression.length > MAX_LEN) throw new CalcError("Expression too long.");
  const toks = tokenize(expression.replace(/(\d),(\d{3})/g, "$1$2"));
  if (!toks.length) throw new CalcError("Empty expression.");
  let pos = 0;
  let depth = 0;
  const peek = () => toks[pos];
  const isOp = (v: string) => peek()?.t === "op" && (peek() as { v: string }).v === v;
  const eat = (v: string) => {
    if (!isOp(v)) throw new CalcError(`Expected "${v}"`);
    pos++;
  };
  const guard = () => { if (++depth > MAX_DEPTH) throw new CalcError("Expression nested too deeply."); };

  function expr(): number {
    let v = term();
    while (isOp("+") || isOp("-")) {
      const op = (toks[pos++] as { v: string }).v;
      const r = term();
      v = op === "+" ? v + r : v - r;
    }
    return v;
  }
  function term(): number {
    let v = unary();
    while (isOp("*") || isOp("/") || (isOp("%") && startsOperand(toks[pos + 1]))) {
      const op = (toks[pos++] as { v: string }).v;
      const r = unary();
      if ((op === "/" || op === "%") && r === 0) throw new CalcError("Division by zero.");
      v = op === "*" ? v * r : op === "/" ? v / r : v % r;
    }
    return v;
  }
  function startsOperand(t?: Tok): boolean {
    return !!t && (t.t === "num" || t.t === "id" || (t.t === "op" && (t.v === "(" || t.v === "-" || t.v === "+")));
  }
  function unary(): number {
    guard();
    try {
      if (isOp("-")) { pos++; return -unary(); }
      if (isOp("+")) { pos++; return unary(); }
      return power();
    } finally { depth--; }
  }
  function power(): number {
    const base = postfix();
    if (isOp("^")) { pos++; return Math.pow(base, unary()); }
    return base;
  }
  function postfix(): number {
    let v = primary();
    while (isOp("%") && !startsOperand(toks[pos + 1])) { pos++; v = v / 100; }
    return v;
  }
  function primary(): number {
    const t = toks[pos];
    if (!t) throw new CalcError("Unexpected end of expression.");
    if (t.t === "num") { pos++; return t.v; }
    if (t.t === "id") {
      pos++;
      if (t.v in CONSTS) return CONSTS[t.v];
      const f = Object.hasOwn(FUNCS, t.v) ? FUNCS[t.v] : undefined;
      if (!f) throw new CalcError(`Unknown name "${t.v}".`);
      eat("(");
      guard();
      const args: number[] = [expr()];
      while (isOp(",")) { pos++; args.push(expr()); }
      depth--;
      eat(")");
      if (args.length < f.arity[0] || args.length > f.arity[1]) throw new CalcError(`${t.v}() takes ${f.arity[0]}–${f.arity[1]} argument(s).`);
      return f.fn(...args);
    }
    if (t.v === "(") {
      pos++;
      guard();
      const v = expr();
      depth--;
      eat(")");
      return v;
    }
    throw new CalcError(`Unexpected "${t.v}".`);
  }

  const result = expr();
  if (pos < toks.length) throw new CalcError(`Unexpected "${(toks[pos] as { v: unknown }).v}".`);
  if (!Number.isFinite(result)) throw new CalcError("Result is not a finite number.");
  return result;
}
