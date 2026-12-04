import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';

@Controller('maps')
@UseGuards(JwtAuthGuard)
export class MapsController {
  private get goongKey(): string {
    return (process.env.GOONG_API_KEY || '').trim();
  }

  private async fetchJson(url: string, headers?: Record<string, string>): Promise<any | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers,
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  @Get('autocomplete')
  async autocomplete(@Query('input') input = '') {
    const q = input.trim();
    if (q.length < 2) {
      return { success: true, data: { status: 'ZERO_RESULTS', predictions: [] } };
    }
    if (this.goongKey) {
      const url = `https://rsapi.goong.io/Place/AutoComplete?input=${encodeURIComponent(q)}&api_key=${encodeURIComponent(this.goongKey)}`;
      const data = await this.fetchJson(url);
      if (data) {
        return { success: true, data };
      }
    }
    return { success: true, data: { status: 'ZERO_RESULTS', predictions: [] } };
  }

  @Get('place-detail')
  async placeDetail(@Query('placeId') placeId = '') {
    const pid = placeId.trim();
    if (!pid || !this.goongKey) {
      return { success: true, data: { status: 'NOT_FOUND', result: null } };
    }
    const url = `https://rsapi.goong.io/Place/Detail?place_id=${encodeURIComponent(pid)}&api_key=${encodeURIComponent(this.goongKey)}`;
    const data = await this.fetchJson(url);
    return { success: true, data: data || { status: 'NOT_FOUND', result: null } };
  }

  @Get('geocode')
  async geocode(@Query('address') address = '') {
    const q = address.trim();
    if (q.length < 3) {
      return { success: true, data: { status: 'ZERO_RESULTS', results: [] } };
    }
    if (this.goongKey) {
      const url = `https://rsapi.goong.io/Geocode?address=${encodeURIComponent(q)}&api_key=${encodeURIComponent(this.goongKey)}`;
      const data = await this.fetchJson(url);
      if (data?.status === 'OK' && Array.isArray(data?.results) && data.results.length > 0) {
        return { success: true, data };
      }
    }
    const osmUrl = `https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=vn&q=${encodeURIComponent(q)}`;
    const osm = await this.fetchJson(osmUrl, { 'User-Agent': 'SmartOrderButton/1.0' });
    if (Array.isArray(osm) && osm.length > 0) {
      const lat = Number(osm[0].lat);
      const lng = Number(osm[0].lon);
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        return {
          success: true,
          data: {
            status: 'OK',
            results: [
              {
                formatted_address: osm[0].display_name || q,
                geometry: { location: { lat, lng } },
              },
            ],
          },
        };
      }
    }
    return { success: true, data: { status: 'ZERO_RESULTS', results: [] } };
  }

  @Get('reverse')
  async reverse(@Query('lat') latStr = '', @Query('lng') lngStr = '') {
    const lat = Number(latStr);
    const lng = Number(lngStr);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return { success: true, data: { status: 'INVALID_REQUEST', results: [] } };
    }
    if (this.goongKey) {
      const url = `https://rsapi.goong.io/Geocode?latlng=${lat},${lng}&api_key=${encodeURIComponent(this.goongKey)}`;
      const data = await this.fetchJson(url);
      if (data?.status === 'OK' && Array.isArray(data?.results) && data.results.length > 0) {
        return { success: true, data };
      }
    }
    const osmUrl = `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}`;
    const osm = await this.fetchJson(osmUrl, { 'User-Agent': 'SmartOrderButton/1.0' });
    if (osm?.display_name) {
      return {
        success: true,
        data: {
          status: 'OK',
          results: [
            {
              formatted_address: osm.display_name,
              geometry: { location: { lat, lng } },
            },
          ],
        },
      };
    }
    return { success: true, data: { status: 'ZERO_RESULTS', results: [] } };
  }
}
