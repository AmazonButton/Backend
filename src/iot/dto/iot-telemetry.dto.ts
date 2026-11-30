import { IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

export class IotTelemetryDto {
  @ApiPropertyOptional({ description: 'Mức pin thiết bị (0-100)', example: 98 })
  @IsOptional()
  @IsInt({ message: 'battery phải là số nguyên' })
  @Min(0, { message: 'battery tối thiểu 0%' })
  @Max(100, { message: 'battery tối đa 100%' })
  battery?: number;

  @ApiPropertyOptional({ description: 'Điện áp pin thực tế trên mạch (Volt)', example: 4.12 })
  @IsOptional()
  @IsNumber({}, { message: 'voltage phải là số' })
  @Min(0, { message: 'voltage tối thiểu 0V' })
  @Max(24, { message: 'voltage không hợp lệ' })
  voltage?: number;

  @ApiPropertyOptional({ description: 'Cường độ tín hiệu WiFi RSSI (dBm)', example: -55 })
  @IsOptional()
  @IsInt({ message: 'rssi phải là số nguyên' })
  @Min(-150, { message: 'rssi không hợp lệ' })
  @Max(0, { message: 'rssi không hợp lệ' })
  rssi?: number;

  @ApiPropertyOptional({ description: 'Địa chỉ IP cục bộ của ESP32-S3 để hỗ trợ Web/Mobile OTA', example: '192.168.1.42' })
  @IsOptional()
  @IsString({ message: 'ipAddress phải là chuỗi ký tự' })
  @MaxLength(64, { message: 'ipAddress tối đa 64 ký tự' })
  ipAddress?: string;

  @ApiPropertyOptional({ description: 'Phiên bản firmware đang chạy trên ESP32-S3', example: '4.8.0-ESP32S3-OTA-TEST' })
  @IsOptional()
  @IsString({ message: 'firmwareVersion phải là chuỗi ký tự' })
  @MaxLength(100, { message: 'firmwareVersion tối đa 100 ký tự' })
  firmwareVersion?: string;
}