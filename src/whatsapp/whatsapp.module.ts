import { Module } from '@nestjs/common';
import { WhatsappController } from './whatsapp.controller';
import { WhatsappService } from './whatsapp.service';
import { WhatsappBridgeGuard } from './whatsapp-bridge.guard';

@Module({
  controllers: [WhatsappController],
  providers: [WhatsappService, WhatsappBridgeGuard],
  exports: [WhatsappService],
})
export class WhatsappModule {}
