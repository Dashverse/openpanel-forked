import { type MathNode, parse } from 'mathjs';

const binaryOperators: Record<string, (a: number, b: number) => number> = {
  add: (a, b) => a + b,
  subtract: (a, b) => a - b,
  multiply: (a, b) => a * b,
  divide: (a, b) => a / b,
};

const unaryOperators: Record<string, (a: number) => number> = {
  unaryMinus: (a) => -a,
  unaryPlus: (a) => a,
};

/**
 * Evaluate a chart formula (e.g. `A+B`, `A/B*100`, `(A-B)/B`).
 *
 * Only number literals, series ids present in the scope (A, B, C, ...),
 * + - * /, unary minus/plus and parentheses are supported. The tree from
 * mathjs' parser is walked here and never compiled or evaluated by mathjs.
 * Anything else throws.
 */
export function evaluateFormula(
  formula: string,
  scope: Record<string, number>,
): number {
  return evaluateNode(parse(formula), scope);
}

function evaluateNode(node: MathNode, scope: Record<string, number>): number {
  if (node.type === 'ConstantNode') {
    const { value } = node as MathNode & { value: unknown };
    if (typeof value === 'number') {
      return value;
    }
  }

  if (node.type === 'SymbolNode') {
    const { name } = node as MathNode & { name: string };
    const value = Object.hasOwn(scope, name) ? scope[name] : undefined;
    if (typeof value === 'number') {
      return value;
    }
    throw new Error(`Unknown series in formula: ${name}`);
  }

  if (node.type === 'ParenthesisNode') {
    const { content } = node as MathNode & { content: MathNode };
    return evaluateNode(content, scope);
  }

  if (node.type === 'OperatorNode') {
    const { fn, args } = node as MathNode & { fn: string; args: MathNode[] };
    if (args.length === 2 && Object.hasOwn(binaryOperators, fn)) {
      return binaryOperators[fn]!(
        evaluateNode(args[0]!, scope),
        evaluateNode(args[1]!, scope),
      );
    }
    if (args.length === 1 && Object.hasOwn(unaryOperators, fn)) {
      return unaryOperators[fn]!(evaluateNode(args[0]!, scope));
    }
  }

  throw new Error(`Unsupported formula syntax: ${node.type}`);
}
