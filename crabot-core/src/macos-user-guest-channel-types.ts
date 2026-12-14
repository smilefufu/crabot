/** Canonical internal transport fields: protocol-macos-user-guest-channels. No execution authority. */
export type MacUserGuestSessionFrame =
  | { version: 1; event: 'bind'; installation_id: string; instance_id: string; core_generation: string; vm_id: string; nonce: string }
  | { version: 1; event: 'bound'; nonce: string; guest_boot_id: string }

export type MacUserGuestChannelFrame =
  | { version: 1; event: 'open' | 'opened' | 'close' | 'closed'; channel_id: number }
  | { version: 1; event: 'data'; channel_id: number; data_base64: string }
  | { version: 1; event: 'window'; channel_id: number; bytes: number }
  | { version: 1; event: 'rejected'; channel_id: number; code: 'NOT_READY' | 'CAPACITY_WAIT' | 'SERVICE_UNAVAILABLE' }
