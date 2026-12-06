import { ExecutionContext, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuthGuard } from '@nestjs/passport';
import { timingSafeEqual } from 'node:crypto';

function safeMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

@Injectable()
export class WhatsappBridgeGuard extends AuthGuard('jwt') {
  constructor(private readonly configService: ConfigService) {
    super();
  }

  canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest<{ headers?: Record<string, string | string[] | undefined> }>();
    const configuredSecret = (this.configService.get<string>('WHATSAPP_BRIDGE_SECRET') || '').trim();

    if (configuredSecret && req?.headers) {
      const headerSecretRaw = req.headers['x-bridge-secret'];
      const headerSecret = Array.isArray(headerSecretRaw) ? headerSecretRaw[0] : headerSecretRaw;
      if (typeof headerSecret === 'string' && safeMatch(headerSecret.trim(), configuredSecret)) {
        return true;
      }

      const authHeaderRaw = req.headers['authorization'];
      const authHeader = Array.isArray(authHeaderRaw) ? authHeaderRaw[0] : authHeaderRaw;
      if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
        const bearerToken = authHeader.slice(7).trim();
        if (safeMatch(bearerToken, configuredSecret)) {
          return true;
        }
      }
    }

    return super.canActivate(context);
  }
}
