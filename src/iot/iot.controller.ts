import { Controller, Post, Get, Patch, Body, UseGuards, Request, Inject, HttpCode } from '@nestjs/common';
import { IotService } from './iot.service';
import { HmacAuthGuard } from '../common/guards/hmac-auth.guard';
import { IotEventDto } from './dto/iot-event.dto';
import { IotTelemetryDto } from './dto/iot-telemetry.dto';
import { UpdateIotConfigDto } from './dto/update-iot-config.dto';

@UseGuards(HmacAuthGuard)
@Controller('iot')
export class IotController {
  constructor(@Inject(IotService) private readonly iotService: IotService) {}

  @HttpCode(200)
  @Post('events')
  handleEvent(@Request() req: any, @Body() body: IotEventDto) {
    return this.iotService.handleEvent(req.device, body);
  }

  @Post('telemetry')
  handleTelemetry(@Request() req: any, @Body() body: IotTelemetryDto) {
    return this.iotService.handleTelemetry(req.device, body);
  }

  @Get('config')
  getConfig(@Request() req: any) {
    return this.iotService.getConfig(req.device);
  }

  @Patch('config')
  updateConfig(@Request() req: any, @Body() body: UpdateIotConfigDto) {
    return this.iotService.syncConfigFromDevice(req.device, body);
  }
}
