
describe('AllowlistSms (development safety)', () => {
  it('sends for real only to listed numbers; everyone else is printed, never sent', async () => {
    const { AllowlistSms } = await import('../src/auth/sms');
    const sent: string[] = [], printed: string[] = [];
    const real = { live: true, send: async (to: string) => { sent.push(to); } };
    const fb = { live: false, send: async (to: string) => { printed.push(to); } };
    const s = new AllowlistSms(real, ['+2348030000001'], fb);
    await s.send('+2348030000001', 'x'); await s.send('+2348010000001', 'y');
    expect(sent).toEqual(['+2348030000001']);
    expect(printed).toEqual(['+2348010000001']);
    const none = new AllowlistSms(real, [], fb); await none.send('+2348030000001', 'z');
    expect(sent).toHaveLength(1);                         // empty list: nothing real
  });
});
