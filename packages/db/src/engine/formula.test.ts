import { describe, expect, it } from 'vitest';
import { evaluateFormula } from './formula';

const scope = { A: 10, B: 4 };

describe('evaluateFormula', () => {
  it.each([
    ['A+B', 14],
    ['A-B', 6],
    ['A/B*100', 250],
    ['(A-B)/B', 1.5],
    ['-A + 2.5', -7.5],
    ['+A', 10],
    ['A * (B + 1) / 2', 25],
    ['1e2 / A', 10],
  ])('evaluates %s', (formula, expected) => {
    expect(evaluateFormula(formula, scope)).toBe(expected);
  });

  it('returns Infinity for division by zero (caller treats it as no value)', () => {
    expect(evaluateFormula('A/0', scope)).toBe(Number.POSITIVE_INFINITY);
  });

  it.each([
    ['function call', 'sqrt(A)'],
    ['nested function call', 'A + max(A, B)'],
    ['property access', 'A.constructor'],
    ['index access', 'A[1]'],
    ['matrix literal', '[A, B]'],
    ['assignment', 'C = A + B'],
    ['function assignment', 'f(x) = x'],
    ['string constant', '"A"'],
    ['unknown symbol', 'A + C'],
    ['built-in constant', 'pi * A'],
    ['prototype key', 'constructor'],
    ['power operator', 'A ^ B'],
    ['modulo operator', 'A % B'],
    ['conditional', 'A > B ? A : B'],
    ['comparison', 'A > B'],
    ['object literal', '{a: A}'],
    ['range', '1:3'],
    ['multiple expressions', 'A; B'],
  ])('rejects %s', (_, formula) => {
    expect(() => evaluateFormula(formula, scope)).toThrow();
  });
});
