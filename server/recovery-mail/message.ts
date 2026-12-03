import { recoveryMailOrigin, requireThat, validMailbox, type MailBinding } from './proof.ts'

const boundary = 'demousd-recovery-alternatives-v1'
const copy = {
  verify: {
    subject: 'Verify your demoUSD recovery email',
    detail: 'Confirm this inbox before enrolling a recovery contact for your wallet.',
    action: 'Review email verification',
    caution: 'If you did not request this, ignore this email. Your inbox will not be verified.',
  },
  cancel: {
    subject: 'A recovery was requested for your demoUSD wallet',
    detail: 'If this was not you, open the link and confirm cancellation of this request.',
    action: 'Review recovery cancellation',
    caution: 'This link can stop only this request. It cannot approve recovery or move funds.',
  },
}

function mimePart(type: string, content: string) {
  requireThat(type === 'plain' || type === 'html', 'Unexpected recovery mail MIME type')
  requireThat(content.length > 0, 'Empty recovery mail part')
  const encoded = Buffer.from(content, 'utf8').toString('base64')
  const lines = encoded.match(/.{1,76}/g)
  requireThat(lines !== null, 'Unexpected recovery mail part size')
  requireThat(lines.length <= 64, 'Unexpected recovery mail part size')

  return [
    `--${boundary}`,
    `Content-Type: text/${type}; charset=UTF-8`,
    'Content-Transfer-Encoding: base64',
    '',
    ...lines,
  ].join('\r\n')
}

/** Called with the same validated binding used to derive the token. No remote assets or forms. */
export function recoveryMime(sender: string, binding: MailBinding, token: string) {
  requireThat(validMailbox(sender), 'Invalid mailbox')
  requireThat(validMailbox(binding.recipient), 'Invalid mailbox')
  requireThat(/^[a-f0-9]{64}$/.test(token), 'Invalid recovery mail fields')
  requireThat(/^[A-Za-z0-9_-]{1,128}$/.test(binding.requestId), 'Invalid recovery mail fields')

  const { subject, detail, action, caution } = copy[binding.purpose]
  const url = `${recoveryMailOrigin}/recovery/${binding.purpose}#${token}`
  const review = 'Opening the link does not change your wallet. Never share this link.'
  const reference = `Request: ${binding.requestId}`
  const plain = [subject, detail, reference, `${action}:\r\n${url}`, caution, review].join(
    '\r\n\r\n',
  )
  const html = [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    `<title>${subject}</title></head><body><h1>${subject}</h1>`,
    `<p>${detail}</p><p>${reference}</p>`,
    `<p><a ses:no-track href="${url}" rel="noreferrer">${action}</a></p>`,
    `<p>${caution}</p><p>${review}</p></body></html>`,
  ].join('')

  return [
    `From: ${sender}`,
    `To: ${binding.recipient}`,
    `Subject: ${subject}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    mimePart('plain', plain),
    mimePart('html', html),
    `--${boundary}--`,
    '',
  ].join('\r\n')
}
