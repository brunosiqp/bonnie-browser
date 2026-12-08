import { describe, expect, it } from 'vitest';
import { CronError, cronMatches, nextCronTime, parseCron } from './cron.js';
import { evaluateExpression, ExpressionError, renderTemplate, renderText } from './expr.js';
import { TaskDefinitionSchema } from './model.js';

describe('cron', () => {
  it('finds the next matching minute in UTC', () => {
    const after = new Date('2026-03-10T10:07:30Z');
    expect(nextCronTime('*/15 * * * *', after)?.toISOString()).toBe('2026-03-10T10:15:00.000Z');
    expect(nextCronTime('0 9 * * *', after)?.toISOString()).toBe('2026-03-11T09:00:00.000Z');
    expect(nextCronTime('30 8 1 * *', after)?.toISOString()).toBe('2026-04-01T08:30:00.000Z');
    // 2026-03-10 is a Tuesday.
    expect(nextCronTime('0 0 * * mon', after)?.toISOString()).toBe('2026-03-16T00:00:00.000Z');
    expect(nextCronTime('0 0 * * 7', after)?.toISOString()).toBe('2026-03-15T00:00:00.000Z');
  });

  it('is strictly after the reference time', () => {
    expect(nextCronTime('* * * * *', new Date('2026-01-01T00:00:00Z'))?.toISOString()).toBe('2026-01-01T00:01:00.000Z');
  });

  it('matches either day field when both are restricted', () => {
    const schedule = parseCron('0 0 13 * fri');
    expect(cronMatches(schedule, new Date('2026-03-13T00:00:00Z'))).toBe(true);
    expect(cronMatches(schedule, new Date('2026-03-20T00:00:00Z'))).toBe(true);
    expect(cronMatches(schedule, new Date('2026-03-14T00:00:00Z'))).toBe(false);
  });

  it('rejects malformed expressions', () => {
    for (const bad of ['', '* * * *', '60 * * * *', '* 24 * * *', '*/0 * * * *', '5-1 * * * *', 'a b c d e']) {
      expect(() => parseCron(bad), bad).toThrow(CronError);
    }
  });
});

describe('expressions', () => {
  it('evaluates arithmetic, comparison, access and built-ins', () => {
    const variables = { input: { name: 'Avery', tags: ['a', 'b'] }, rows: [{ amount: '1,200.50' }, { amount: '10' }] };
    expect(evaluateExpression('1 + 2 * 3')).toBe(7);
    expect(evaluateExpression('input.name + "!"', variables)).toBe('Avery!');
    expect(evaluateExpression('len(input.tags) == 2 && contains(input.tags, "b")', variables)).toBe(true);
    expect(evaluateExpression('sum(pluck(rows, "amount"))', variables)).toBe(1210.5);
    expect(evaluateExpression('missing?.deep ?? "fallback"', variables)).toBe('fallback');
    expect(evaluateExpression('number(rows[1].amount) > 50 ? "big" : "small"', variables)).toBe('small');
  });

  it('cannot reach prototypes, globals or unknown functions', () => {
    expect(() => evaluateExpression('input.constructor', { input: {} })).toThrow(ExpressionError);
    expect(() => evaluateExpression('input["__proto__"]', { input: {} })).toThrow(ExpressionError);
    expect(() => evaluateExpression('constructor')).toThrow(ExpressionError);
    expect(evaluateExpression('process')).toBeUndefined();
    expect(evaluateExpression('"abc".toString')).toBeUndefined();
    expect(() => evaluateExpression('eval("1")')).toThrow(/Unknown function/);
    expect(() => evaluateExpression('input.name()', { input: { name: 'x' } })).toThrow(/Only built-in functions/);
    expect(() => evaluateExpression('a = 1')).toThrow(ExpressionError);
  });

  it('renders templates, keeping the value of a lone placeholder', () => {
    const variables = { input: { n: 3, list: [1, 2] } };
    expect(renderTemplate('{{ input.list }}', variables)).toEqual([1, 2]);
    expect(renderTemplate('n={{ input.n }} and {{ input.n * 2 }}', variables)).toBe('n=3 and 6');
    expect(renderText('<secret>password</secret> for {{ input.n }}', variables)).toBe('<secret>password</secret> for 3');
  });
});

describe('task definition schema', () => {
  it('accepts nested steps and rejects unknown actions', () => {
    const parsed = TaskDefinitionSchema.safeParse({
      steps: [
        { action: 'navigate', url: '/form' },
        { action: 'if', condition: 'input.go', then: [{ action: 'click', target: { role: 'button', name: 'Send' } }] },
        { action: 'for_each', items: 'input.rows', steps: [{ action: 'fill', target: '#name', text: '{{ item }}' }] },
      ],
    });
    expect(parsed.success).toBe(true);
    expect(TaskDefinitionSchema.safeParse({ steps: [{ action: 'launch_missiles' }] }).success).toBe(false);
    expect(TaskDefinitionSchema.safeParse({ steps: [] }).success).toBe(false);
    expect(TaskDefinitionSchema.safeParse({ steps: [{ action: 'click', target: { ref: 3 } }] }).success).toBe(false);
  });
});
