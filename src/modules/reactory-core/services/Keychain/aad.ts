/**
 * The additional authenticated data a keychain record is bound to.
 *
 * Shared by the service and the rotation script, which must agree exactly.
 * Ids are lower-case ObjectId hex. No imports: the rotation script loads this
 * under plain ts-node, without the `@reactory/*` path aliases.
 */
export const userSecretAad = (userId: string, clientId: string, name: string): string[] => [
  userId,
  clientId,
  name,
];
