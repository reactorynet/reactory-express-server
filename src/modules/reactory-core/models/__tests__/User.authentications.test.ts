import UserModel from '../User';

/**
 * `User.removeAuthentication` against the real Mongoose model.
 *
 * It used to call `remove()` on the stored entry, a subdocument method that
 * Mongoose 7 removed, so it threw whenever the entry existed and nothing was
 * ever removed. Every caller's own test mocks this method, so only a test on
 * the real model can catch that.
 *
 * No database: `save` is replaced, and the pending update is read from the
 * document instead.
 */

const userWith = (providers: string[]): any => {
  const created: any = new UserModel({
    firstName: 'Auth',
    lastName: 'Test',
    email: 'auth.test@example.com',
    createdAt: new Date(),
    updatedAt: new Date(),
    authentications: providers.map((provider) => ({ provider, props: { marker: provider } })),
  });
  // Hydrate from stored data so the document tracks changes the way a loaded user does.
  const user: any = UserModel.hydrate(created.toObject());
  user.save = jest.fn().mockResolvedValue(user);
  return user;
};

const providersOf = (user: any): string[] => user.authentications.map((auth: any) => auth.provider);

describe('User.removeAuthentication', () => {
  it('removes the stored entry and saves the user', async () => {
    const user = userWith(['local', 'ai-provider:example']);

    await expect(user.removeAuthentication('ai-provider:example')).resolves.toBe(true);

    expect(providersOf(user)).toEqual(['local']);
    expect(user.save).toHaveBeenCalledTimes(1);
  });

  it('leaves the other entries untouched', async () => {
    const user = userWith(['local', 'ai-provider:example', 'mcp:example']);
    const removedId = user.authentications[1]._id.toString();

    await user.removeAuthentication('ai-provider:example');

    expect(providersOf(user)).toEqual(['local', 'mcp:example']);
    expect(user.authentications[0].props).toEqual({ marker: 'local' });
    expect(user.authentications[1].props).toEqual({ marker: 'mcp:example' });
    expect(user.authentications.id(removedId)).toBeNull();
  });

  it('marks the removal as a change to write to the database', async () => {
    const user = userWith(['local', 'ai-provider:example']);
    const removedId = user.authentications[1]._id.toString();

    await user.removeAuthentication('ai-provider:example');

    expect(user.isModified('authentications')).toBe(true);
    const [, update] = user.$__delta();
    expect(JSON.parse(JSON.stringify(update.$pull))).toEqual({
      authentications: { _id: { $in: [removedId] } },
    });
  });

  it('returns false and does not save when there is no such entry', async () => {
    const user = userWith(['local']);

    await expect(user.removeAuthentication('ai-provider:example')).resolves.toBe(false);

    expect(providersOf(user)).toEqual(['local']);
    expect(user.save).not.toHaveBeenCalled();
  });

  it('returns false for an empty provider key', async () => {
    const user = userWith(['local']);

    await expect(user.removeAuthentication('')).resolves.toBe(false);

    expect(user.save).not.toHaveBeenCalled();
  });
});
