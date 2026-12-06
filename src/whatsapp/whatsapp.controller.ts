import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { IsBoolean, IsIn, IsOptional, IsString } from 'class-validator';
import { Public } from '../common/decorators/public.decorator';
import { WhatsappBridgeGuard } from './whatsapp-bridge.guard';
import { WhatsappService } from './whatsapp.service';

class StartSessionDto {
  @IsOptional()
  @IsBoolean()
  forceNew?: boolean;
}

class PairCodeDto {
  @IsString()
  phone!: string;
}

class SendWhatsappDto {
  @IsOptional()
  @IsIn(['business', 'normal'])
  session?: 'business' | 'normal';

  @IsString()
  phone!: string;

  @IsString()
  message!: string;

  @IsOptional()
  @IsString()
  upi_link?: string;

  @IsOptional()
  @IsString()
  attachment_url?: string;
}

@ApiTags('whatsapp')
@ApiBearerAuth('access-token')
@ApiHeader({ name: 'X-Bridge-Secret', required: false, description: 'Shared secret for remote backend calls' })
@Public()
@Controller('whatsapp')
export class WhatsappController {
  constructor(
    private readonly whatsappService: WhatsappService,
    private readonly configService: ConfigService,
  ) {}

  @Get('health')
  @ApiOperation({ summary: 'Check WhatsApp bridge health' })
  health() {
    const secretConfigured = Boolean((this.configService.get<string>('WHATSAPP_BRIDGE_SECRET') || '').trim());
    return {
      ok: true,
      service: 'togger-whatsapp-bridge',
      secretConfigured,
    };
  }

  @Get('sessions')
  @UseGuards(WhatsappBridgeGuard)
  @ApiOperation({ summary: 'Get WhatsApp Business & Normal session states and recent sent messages' })
  getSessions() {
    return this.whatsappService.getAllSessionsPayload();
  }

  @Get('status')
  @UseGuards(WhatsappBridgeGuard)
  @ApiOperation({ summary: 'Alias for WhatsApp session states' })
  getStatus() {
    return this.whatsappService.getAllSessionsPayload();
  }

  @Post('sessions/:id/start')
  @UseGuards(WhatsappBridgeGuard)
  @ApiOperation({ summary: 'Start or generate QR code for a WhatsApp session slot' })
  async startSession(@Param('id') id: string, @Body() body: StartSessionDto) {
    const session = await this.whatsappService.startSession(id, Boolean(body?.forceNew));
    return { ok: true, session };
  }

  @Post('sessions/:id/pair-code')
  @UseGuards(WhatsappBridgeGuard)
  @ApiOperation({ summary: 'Generate 8-digit WhatsApp pairing code for a session slot' })
  async pairCode(@Param('id') id: string, @Body() body: PairCodeDto) {
    return this.whatsappService.requestPairingCode(id, body.phone);
  }

  @Post('sessions/:id/logout')
  @UseGuards(WhatsappBridgeGuard)
  @ApiOperation({ summary: 'Disconnect and remove saved credentials for a WhatsApp session slot' })
  async logout(@Param('id') id: string) {
    const session = await this.whatsappService.logoutSession(id);
    return { ok: true, session };
  }

  @Post('send')
  @UseGuards(WhatsappBridgeGuard)
  @ApiOperation({ summary: 'Send a WhatsApp message through a linked session slot' })
  async send(@Body() body: SendWhatsappDto) {
    return this.whatsappService.sendMessage(body);
  }
}
