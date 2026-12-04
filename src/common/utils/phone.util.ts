/**
 * Chuẩn hóa chuỗi SĐT Việt Nam sang các biến thể tương đương (`0xxx`, `+84xxx`, `84xxx`)
 * để tìm kiếm đồng nhất giữa dữ liệu lưu định dạng nội địa và E.164 quốc tế.
 */
export function buildVietnamesePhoneVariants(rawPhone?: string | null): string[] {
  const trimmed = String(rawPhone || '').trim();
  if (!trimmed) {
    return [];
  }

  const compact = trimmed.replace(/[\s\-().]/g, '');
  const variants = new Set<string>([trimmed]);
  if (compact) {
    variants.add(compact);
  }

  let nationalCore: string | null = null;
  if (/^\+84\d{8,10}$/.test(compact)) {
    nationalCore = compact.slice(3);
  } else if (/^84\d{8,10}$/.test(compact)) {
    nationalCore = compact.slice(2);
  } else if (/^0\d{8,10}$/.test(compact)) {
    nationalCore = compact.slice(1);
  }

  if (nationalCore) {
    variants.add(`0${nationalCore}`);
    variants.add(`+84${nationalCore}`);
    variants.add(`84${nationalCore}`);
  }

  return Array.from(variants);
}

/**
 * Ghép địa chỉ hiển thị đầy đủ từ bản ghi `customer_addresses`.
 */
export function formatCustomerAddressText(
  addr?: {
    addressDetail?: string | null;
    ward?: string | null;
    district?: string | null;
    province?: string | null;
  } | null,
): string | null {
  if (!addr) {
    return null;
  }
  const parts = [addr.addressDetail, addr.ward, addr.district, addr.province]
    .map((part) => (typeof part === 'string' ? part.trim() : ''))
    .filter(Boolean);
  return parts.length > 0 ? parts.join(', ') : null;
}
