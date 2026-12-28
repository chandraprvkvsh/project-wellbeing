import { describe, expect, it } from "vitest";
import { calculate, CalcError } from "@/server/tools/calculator";

describe("safe calculator", () => {
  it.each([
    ["1+2*3", 7],
    ["(1+2)*3", 9],
    ["2^3^2", 512],
    ["-2^2", -4],
    ["10 % 3", 1],
    ["25% * 200", 50],
    ["1,000 + 500", 1500],
    ["sqrt(16) + abs(-3)", 7],
    ["round(3.14159, 2)", 3.14],
    ["max(1, 5, 3) - min(4, 2)", 3],
    ["10000 * (1 + 0.07)^10", 10000 * 1.07 ** 10],
    ["pi * 2", Math.PI * 2],
  ])("%s", (expr, expected) => {
    expect(calculate(expr)).toBeCloseTo(expected as number, 9);
  });

  it.each([
    "process.exit(1)",
    "require('fs')",
    "constructor.constructor('return 1')()",
    "__proto__",
    "globalThis",
    "1; 2",
    "`1`",
    "this",
    "toString()",
    "a + 1",
    "1 +",
    "(1",
    "1/0",
    "sqrt()",
    "",
  ])("rejects %j", (expr) => {
    expect(() => calculate(expr)).toThrow(CalcError);
  });

  it("bounds length and nesting depth", () => {
    expect(() => calculate("1+".repeat(200) + "1")).toThrow(CalcError);
    expect(() => calculate("(".repeat(100) + "1" + ")".repeat(100))).toThrow(CalcError);
    expect(() => calculate("-".repeat(100) + "1")).toThrow(CalcError);
  });
});
