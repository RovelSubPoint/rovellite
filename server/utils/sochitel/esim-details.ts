// Sochitel sends an eSIM's details as one line of text and no QR image:
//   … Android: LPA:1$<address>$<code> - iPhone: SM-DP+ Address: <address> , Activation Code: <code> , ICCID: <digits>
import { Buffer } from 'node:buffer'
import { renderSVG } from 'uqr'

const LPA = /LPA:1\$([^\s$,<]+)\$[^\s,<]+/i
const ADDRESS = /SM-DP\+\s*Address\s*:\s*([^\s,<]+)/i
const ACTIVATION_CODE = /Activation Code\s*:\s*([^\s,<]+)/i
const ICCID = /ICCID\s*:\s*(\d{18,22})/i

export interface EsimDetails {
  /** SVG data URI made from `lpaCode`: use it as an image's src */
  qrCode: string
  /** Typed in on Android */
  lpaCode: string
  /** Typed in on iPhone, with `activationCode` */
  smdpAddress: string
  activationCode: string
  iccid: string | null
}

/** Null when the text holds no LPA code: show the instructions themselves instead. */
export function readEsimDetails(instructions: string | null): EsimDetails | null {
  const lpa = instructions?.match(LPA)
  if (!instructions || !lpa)
    return null
  const [lpaCode, address] = lpa
  return {
    qrCode: `data:image/svg+xml;base64,${Buffer.from(renderSVG(lpaCode, { ecc: 'M', border: 4 })).toString('base64')}`,
    lpaCode,
    smdpAddress: instructions.match(ADDRESS)?.[1] ?? address!,
    activationCode: instructions.match(ACTIVATION_CODE)?.[1] ?? lpaCode.split('$')[2]!,
    iccid: instructions.match(ICCID)?.[1] ?? null,
  }
}
