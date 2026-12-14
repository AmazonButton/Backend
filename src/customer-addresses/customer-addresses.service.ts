import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Logger,
  Inject,
  Optional,
} from '@nestjs/common';
import { CustomerAddressesRepository } from './customer-addresses.repository';
import { CreateCustomerAddressDto } from './dto/create-customer-address.dto';
import { UpdateCustomerAddressDto } from './dto/update-customer-address.dto';
import { CustomerAddressResponseDto } from './dto/customer-address-response.dto';
import { requirePositivePostgresBigInt } from '../common/utils/validation.util';
import { EventsGateway } from '../websocket/events.gateway';

@Injectable()
export class CustomerAddressesService {
  private readonly logger = new Logger(CustomerAddressesService.name);

  constructor(
    private readonly addressRepo: CustomerAddressesRepository,
    @Optional() @Inject(EventsGateway) private readonly eventsGateway?: EventsGateway,
  ) { }

  private emitAddressUpdated(
    action: 'CREATE' | 'UPDATE' | 'DELETE',
    customerId: bigint,
    user: any,
    address?: any,
  ) {
    const userId = user?.userId || user?.id;
    const payload = {
      customerId: customerId.toString(),
      addressId: address?.addressId?.toString(),
      isDefault: address?.isDefault,
      action,
    };
    this.eventsGateway?.emitToCustomer?.(customerId.toString(), 'CUSTOMER_ADDRESS_UPDATED', payload);
    if (userId) {
      this.eventsGateway?.emitToUser?.(userId.toString(), 'CUSTOMER_ADDRESS_UPDATED', payload);
    }
  }

  private static parseValidCoordPair(
    latRaw: unknown,
    lngRaw: unknown,
  ): { latitude: number; longitude: number } | null {
    if (latRaw == null || lngRaw == null || latRaw === '' || lngRaw === '') {
      return null;
    }
    const latitude = Number(latRaw);
    const longitude = Number(lngRaw);
    if (
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      latitude < -90 ||
      latitude > 90 ||
      longitude < -180 ||
      longitude > 180 ||
      (latitude === 0 && longitude === 0)
    ) {
      return null;
    }
    return { latitude, longitude };
  }

  private async geocodeViaGoong(fullAddress: string): Promise<{ latitude: number; longitude: number } | null> {
    const apiKey = (process.env.GOONG_API_KEY || '').trim();
    const clean = fullAddress.trim();
    if (clean.length < 4) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      if (apiKey) {
        const url = `https://rsapi.goong.io/Geocode?address=${encodeURIComponent(clean)}&api_key=${encodeURIComponent(apiKey)}`;
        const res = await fetch(url, { signal: controller.signal });
        if (res.ok) {
          const json: any = await res.json();
          if (json?.status === 'OK' && Array.isArray(json?.results) && json.results.length > 0) {
            const loc = json.results[0]?.geometry?.location;
            const parsed = CustomerAddressesService.parseValidCoordPair(loc?.lat, loc?.lng);
            if (parsed) return parsed;
          }
        }
      }
      const osmUrl = `https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=vn&q=${encodeURIComponent(clean)}`;
      const osmRes = await fetch(osmUrl, {
        signal: controller.signal,
        headers: { 'User-Agent': 'SmartOrderButton/1.0' },
      });
      if (osmRes.ok) {
        const osm: any = await osmRes.json();
        if (Array.isArray(osm) && osm.length > 0) {
          return CustomerAddressesService.parseValidCoordPair(osm[0]?.lat, osm[0]?.lon);
        }
      }
      return null;
    } catch (err: any) {
      this.logger.warn(`Auto-geocode failed for "${clean.slice(0, 60)}": ${err?.message || err}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async resolveCustomerId(user: any): Promise<bigint> {
    if (user?.customerProfileId) {
      return BigInt(user.customerProfileId);
    }

    if (!user?.userId && !user?.id) {
      throw new ForbiddenException('Không xác định được danh tính người dùng');
    }

    const userId = BigInt(user.userId || user.id);
    let profile = await this.addressRepo.findProfileByUserId(userId);

    if (!profile) {
      // Auto-create customer profile for valid authenticated user
      profile = await this.addressRepo.createProfileForUser(userId, user.phone || null);
    }

    return profile.customerId;
  }

  async listAddresses(user: any): Promise<CustomerAddressResponseDto[]> {
    const customerId = await this.resolveCustomerId(user);
    const addresses = await this.addressRepo.findAllByCustomerId(customerId);
    return addresses.map((addr) => CustomerAddressResponseDto.fromEntity(addr));
  }

  async getAddressById(user: any, addressIdStr: string): Promise<CustomerAddressResponseDto> {
    const customerId = await this.resolveCustomerId(user);
    const addressId = requirePositivePostgresBigInt(addressIdStr, 'addressId');

    const address = await this.addressRepo.findByCustomerAndId(customerId, addressId);
    if (!address) {
      throw new NotFoundException('Không tìm thấy địa chỉ hoặc bạn không có quyền truy cập');
    }

    return CustomerAddressResponseDto.fromEntity(address);
  }

  async createAddress(
    user: any,
    dto: CreateCustomerAddressDto,
  ): Promise<CustomerAddressResponseDto> {
    const customerId = await this.resolveCustomerId(user);
    const provided = CustomerAddressesService.parseValidCoordPair(dto.latitude, dto.longitude);
    let latitude = provided?.latitude;
    let longitude = provided?.longitude;
    if (!provided) {
      const fullAddr = [dto.addressDetail, dto.ward, dto.district, dto.province]
        .filter((s) => typeof s === 'string' && s.trim().length > 0)
        .join(', ');
      const geocoded = await this.geocodeViaGoong(fullAddr);
      if (geocoded) {
        latitude = geocoded.latitude;
        longitude = geocoded.longitude;
      }
    }
    const address = await this.addressRepo.createAddressTx(customerId, {
      ...dto,
      latitude,
      longitude,
    });
    this.emitAddressUpdated('CREATE', customerId, user, address);
    return CustomerAddressResponseDto.fromEntity(address);
  }

  async updateAddress(
    user: any,
    addressIdStr: string,
    dto: UpdateCustomerAddressDto,
  ): Promise<CustomerAddressResponseDto> {
    const customerId = await this.resolveCustomerId(user);
    const addressId = requirePositivePostgresBigInt(addressIdStr, 'addressId');

    const existing = await this.addressRepo.findByCustomerAndId(customerId, addressId);
    if (!existing) {
      throw new NotFoundException('Không tìm thấy địa chỉ hoặc bạn không có quyền truy cập');
    }

    const provided = CustomerAddressesService.parseValidCoordPair(dto.latitude, dto.longitude);
    let nextLat = provided?.latitude;
    let nextLng = provided?.longitude;
    if (!provided) {
      const nextDetail = (dto.addressDetail ?? existing.addressDetail ?? '').trim();
      const nextWard = (dto.ward ?? existing.ward ?? '').trim();
      const nextDistrict = (dto.district ?? existing.district ?? '').trim();
      const nextProvince = (dto.province ?? existing.province ?? '').trim();
      const addressTextChanged =
        (dto.addressDetail !== undefined && nextDetail !== (existing.addressDetail ?? '').trim()) ||
        (dto.ward !== undefined && nextWard !== (existing.ward ?? '').trim()) ||
        (dto.district !== undefined && nextDistrict !== (existing.district ?? '').trim()) ||
        (dto.province !== undefined && nextProvince !== (existing.province ?? '').trim());

      const existingCoords = CustomerAddressesService.parseValidCoordPair(
        existing.latitude,
        existing.longitude,
      );
      if (!addressTextChanged && existingCoords) {
        nextLat = existingCoords.latitude;
        nextLng = existingCoords.longitude;
      } else {
        const fullAddr = [nextDetail, nextWard, nextDistrict, nextProvince]
          .filter((s) => s.length > 0)
          .join(', ');
        const geocoded = await this.geocodeViaGoong(fullAddr);
        if (geocoded) {
          nextLat = geocoded.latitude;
          nextLng = geocoded.longitude;
        } else if (existingCoords && !addressTextChanged) {
          nextLat = existingCoords.latitude;
          nextLng = existingCoords.longitude;
        }
      }
    }

    const updated = await this.addressRepo.updateAddressTx(customerId, addressId, {
      ...dto,
      ...(nextLat !== undefined && nextLng !== undefined
        ? { latitude: nextLat, longitude: nextLng }
        : { latitude: undefined, longitude: undefined }),
    });
    this.emitAddressUpdated('UPDATE', customerId, user, updated);
    return CustomerAddressResponseDto.fromEntity(updated);
  }

  async deleteAddress(user: any, addressIdStr: string): Promise<void> {
    const customerId = await this.resolveCustomerId(user);
    const addressId = requirePositivePostgresBigInt(addressIdStr, 'addressId');

    const existing = await this.addressRepo.findByCustomerAndId(customerId, addressId);
    if (!existing) {
      throw new NotFoundException('Không tìm thấy địa chỉ hoặc bạn không có quyền truy cập');
    }

    // Check if address is currently bound to any IoT button
    const deviceCount = await this.addressRepo.countIoTButtonsByAddress(customerId, addressId);
    if (deviceCount > 0) {
      throw new BadRequestException({
        statusCode: 400,
        errorCode: 'ADDRESS_IN_USE_BY_DEVICE',
        message: 'Không thể xóa địa chỉ đang được gán cho thiết bị IoT',
      });
    }

    await this.addressRepo.deleteAddress(customerId, addressId);
    this.emitAddressUpdated('DELETE', customerId, user, existing);
  }
}
