import { PLACEHOLDER_RED_FLAGS as RS, screenText, MAX_SCREEN_CHARS } from '../src';

const hit = (text: string, id: string) => {
  const r = screenText(RS, text);
  expect([text, r.matchedRuleIds]).toEqual([text, expect.arrayContaining([id])]);
};

describe('placeholder red-flag rule set', () => {
  it('is unsigned placeholder owned by the named Medical Director', () => {
    expect(RS.status).toBe('placeholder');
    expect(RS.medicalDirector).toEqual({ name: 'Dr Rasheed Adeniran', signOff: 'pending' });
    expect(RS.emergencyGuidance).toContain('[EMERGENCY_NUMBER_TO_BE_SET]'); // never an invented number
  });
  it('covers exactly the categories in the D-04 text', () => {
    expect(RS.rules.map((r) => r.id).sort()).toEqual(
      ['anaphylaxis', 'breathing_difficulty', 'chest_pain', 'loss_of_consciousness', 'seizure', 'severe_bleeding', 'stroke_symptoms']);
  });
  it('every pattern compiles', () => {
    for (const r of RS.rules) for (const p of r.patterns) expect(() => new RegExp(p, 'i')).not.toThrow();
  });
});

describe('screening', () => {
  it.each([
    ['I have chest pain since morning', 'chest_pain'], ['my chest is tight', 'chest_pain'], ['pain in my chest', 'chest_pain'],
    ['chest dey pain me', 'chest_pain'],
    ["I can't breathe properly", 'breathing_difficulty'], ['shortness of breath', 'breathing_difficulty'], ['I no fit breathe', 'breathing_difficulty'],
    ['her face is drooping', 'stroke_symptoms'], ['slurred speech and weakness on one side', 'stroke_symptoms'], ['sudden numbness', 'stroke_symptoms'],
    ['he had a seizure', 'seizure'], ['the child is convulsing', 'seizure'], ['she is having fits', 'seizure'],
    ['he is unconscious', 'loss_of_consciousness'], ['she passed out', 'loss_of_consciousness'], ['he is not responding', 'loss_of_consciousness'],
    ['heavy bleeding after the accident', 'severe_bleeding'], ["the bleeding won't stop", 'severe_bleeding'], ['vomiting blood', 'severe_bleeding'],
    ['swelling of my face and lips after eating', 'anaphylaxis'], ['I think it is anaphylaxis', 'anaphylaxis'], ['my throat is closing', 'anaphylaxis'],
  ])('flags %p as %s', (t, id) => hit(t, id));

  it('is case, accent and whitespace insensitive and handles curly apostrophes', () => {
    hit('CHEST    PAIN', 'chest_pain'); hit('I can’t breathe', 'breathing_difficulty'); hit('Sèizure', 'seizure');
  });
  it('can report several categories at once', () => {
    expect(screenText(RS, 'chest pain and I passed out').matchedRuleIds.sort()).toEqual(['chest_pain', 'loss_of_consciousness']);
  });
  it('over-triggers on negation on purpose (safe direction)', () => {
    expect(screenText(RS, 'no chest pain').flagged).toBe(true);
  });
  it('does not flag ordinary non-urgent text, and no-match is NOT a safety statement', () => {
    for (const t of ['mild headache for two days', 'I need a repeat prescription', 'sore throat and runny nose', '']) {
      const r = screenText(RS, t);
      expect(r.flagged).toBe(false);
      expect(Object.keys(r)).not.toContain('safe'); // the result type has no "safe" claim at all
    }
  });
  it('caps input and stays fast on hostile input (no catastrophic backtracking)', () => {
    const big = 'a '.repeat(MAX_SCREEN_CHARS) + 'chest pain'; // red flag beyond the cap
    const t0 = Date.now(); const r = screenText(RS, big);
    expect(Date.now() - t0).toBeLessThan(500);
    expect(r.truncated).toBe(true);
    const evil = ('chest ' + ' '.repeat(50) + 'x').repeat(80);
    const t1 = Date.now(); screenText(RS, evil); expect(Date.now() - t1).toBeLessThan(500);
  });
  it('carries the rule version and status on every result', () => {
    expect(screenText(RS, 'seizure')).toMatchObject({ rulesVersion: 'placeholder-v0', rulesStatus: 'placeholder' });
  });
});
