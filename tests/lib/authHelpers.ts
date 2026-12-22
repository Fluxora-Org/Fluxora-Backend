import { generateToken } from '../../src/lib/auth.js';
import { Permission } from '../../src/middleware/auth.js';

export function generateAdminToken(
  address = 'GADMIN0000000000000000000000000000000000000000000000000000',
): string {
  return generateToken({
    address,
    role: 'admin',
    permissions: Object.values(Permission),
  });
}

export function generateUserToken(address: string): string {
  return generateToken({
    address,
    role: 'user',
    permissions: [Permission.STREAMS_READ],
  });
}

export function generateDpoToken(
  address = 'GDPO00000000000000000000000000000000000000000000000000000000',
): string {
  return generateToken({
    address,
    role: 'data-protection-officer',
    permissions: Object.values(Permission),
  });
}
