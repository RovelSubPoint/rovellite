import type { VirtualAccountData } from '../../../types/palmpay'

/** PalmPay echoes the raw BVN back as `licenseNumber`; drop it before storing or returning the data. */
export function withoutLicenseNumber(data: VirtualAccountData): Omit<VirtualAccountData, 'licenseNumber'> {
  const { licenseNumber: _licenseNumber, ...safe } = data
  return safe
}
