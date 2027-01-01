/**
 * `appendCdnAssetToken` — how a resolver keeps an `<img src>` working now that
 * profile folders and organisation assets are private.
 *
 * Ticket: REACTORY-302016408/20261231/4075309483
 */

import { appendCdnAssetToken } from '../assetTokenUrl';
import { verifyCdnAssetToken } from '@reactory/server-core/express/routes/cdnAssetToken';

const USER_ID = '507f1f77bcf86cd799439011';
const PATH = 'organization/607f1f77bcf86cd799439099/logo_default.png';
const BASE = 'http://localhost:4000/cdn/organization/607f1f77bcf86cd799439099/logo_default.png?t=2026123108';

describe('appendCdnAssetToken', () => {
  it('appends a token bound to the path for a signed-in caller', () => {
    const url = appendCdnAssetToken(BASE, PATH, { userId: USER_ID });

    expect(url.startsWith(`${BASE}&asset_token=`)).toBe(true);
    const token = decodeURIComponent(url.split('asset_token=')[1]);
    expect(verifyCdnAssetToken(token, PATH)).toMatchObject({ valid: true, userId: USER_ID });
  });

  it('does not mint a token for the anonymous guest', () => {
    expect(appendCdnAssetToken(BASE, PATH, { userId: '-1' })).toBe(BASE);
    expect(appendCdnAssetToken(BASE, PATH, { userId: 'ANON' })).toBe(BASE);
    expect(appendCdnAssetToken(BASE, PATH, {})).toBe(BASE);
  });

  it('never produces a token that opens a different path', () => {
    const url = appendCdnAssetToken(BASE, PATH, { userId: USER_ID });
    const token = decodeURIComponent(url.split('asset_token=')[1]);

    expect(verifyCdnAssetToken(token, 'organization/another/logo.png')).toMatchObject({
      valid: false,
      reason: 'path-mismatch',
    });
  });

  it('leaves the URL alone when there is nothing to protect', () => {
    expect(appendCdnAssetToken('', PATH, { userId: USER_ID })).toBe('');
    expect(appendCdnAssetToken(BASE, '', { userId: USER_ID })).toBe(BASE);
  });
});
