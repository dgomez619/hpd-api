// Transactional email for new booking requests, sent through Resend's HTTP API
// (no SMTP, so hosts that block SMTP ports are not a problem).
//
// Env vars:
//   RESEND_API_KEY   required to actually send; when missing, sending is skipped with a warning
//   NOTIFY_EMAIL_TO  inbox that receives each new request (admin email)
//   MAIL_FROM        sender of the admin email; must be on a domain verified in Resend
//   MAIL_FROM_NOREPLY sender of the guest confirmation (a no-reply address on the same domain)
//   CONTACT_WHATSAPP optional; digits with country code, shown in the guest confirmation as the way to reach us
//   SITE_URL         public site URL used for links in the emails
const axios = require('axios');
const BookingRequest = require('../models/BookingRequest');

const RESEND_URL = 'https://api.resend.com/emails';
const DEFAULT_FROM = 'Hospedaje Por Días <reservas@hospedajepordias.com>';
const DEFAULT_NOREPLY_FROM = 'Hospedaje Por Días <no-reply@hospedajepordias.com>';
const DEFAULT_SITE_URL = 'https://www.hospedajepordias.com';
const MAX_ATTEMPTS = 3;
const RETRY_BASE_MS = 500;
// Limits how often one address can be sent confirmations, so the form cannot
// be used to mail-bomb a third party.
const GUEST_CONFIRMATIONS_PER_DAY = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

// Single line, bounded length: safe for subjects and other header values.
const singleLine = (value, max = 120) => String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);

const getSiteUrl = () => (process.env.SITE_URL || DEFAULT_SITE_URL).replace(/\/+$/, '');

const formatDate = (value, lang) => new Date(value).toLocaleDateString(lang === 'en' ? 'en-US' : 'es-VE', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC'
});

const countNights = (start, end) => Math.max(0, Math.round((new Date(end) - new Date(start)) / DAY_MS));

const getReference = (booking) => String(booking._id).slice(-8).toUpperCase();

const getPropertyTitle = (property, lang) => {
  const title = lang === 'en'
    ? property.title_en || property.title_es
    : property.title_es || property.title_en;
  return title || 'Propiedad';
};

const row = (label, value) => `
  <tr>
    <td style="padding:8px 0;color:#64748b;font-size:13px;width:140px;vertical-align:top">${escapeHtml(label)}</td>
    <td style="padding:8px 0;color:#0f172a;font-size:14px;font-weight:600">${value}</td>
  </tr>`;

const layout = (heading, intro, rowsHtml, footerHtml) => `<!doctype html>
<html><body style="margin:0;padding:24px;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif">
  <div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:12px;padding:32px">
    <h1 style="margin:0 0 8px;font-size:20px;color:#0f172a">${escapeHtml(heading)}</h1>
    <p style="margin:0 0 20px;font-size:14px;line-height:1.5;color:#475569">${intro}</p>
    <table style="width:100%;border-collapse:collapse;border-top:1px solid #e2e8f0">${rowsHtml}</table>
    <div style="margin-top:24px;font-size:13px;line-height:1.5;color:#64748b">${footerHtml}</div>
  </div>
</body></html>`;

const buildAdminEmail = (booking, property) => {
  const lang = 'es';
  const siteUrl = getSiteUrl();
  const title = getPropertyTitle(property, lang);
  const nights = countNights(booking.startDate, booking.endDate);
  const whatsappDigits = String(booking.whatsapp || '').replace(/\D/g, '');
  const reference = getReference(booking);
  const propertyUrl = property.slug ? `${siteUrl}/property/${encodeURIComponent(property.slug)}` : '';

  // The address is percent-encoded so a crafted value like "a@b.com?bcc=x@y.com"
  // cannot inject extra mailto parameters (e.g. a hidden Bcc) into these links.
  const guestMailto = `mailto:${encodeURIComponent(booking.email)}`;
  // Opens a fresh message to the guest with no quoted content, unlike Reply,
  // which quotes this whole email back to them.
  const replyUrl = `${guestMailto}?subject=${encodeURIComponent(singleLine(`Re: Tu solicitud - ${title}`, 150))}&body=${encodeURIComponent(`Hola ${singleLine(booking.guestName, 80)},\n\n`)}`;

  const rows = [
    row('Referencia', escapeHtml(reference)),
    row('Propiedad', propertyUrl ? `<a href="${escapeHtml(propertyUrl)}" style="color:#0f172a">${escapeHtml(title)}</a>` : escapeHtml(title)),
    property.location ? row('Ciudad', escapeHtml(property.location)) : '',
    row('Check-in', escapeHtml(formatDate(booking.startDate, lang))),
    row('Check-out', escapeHtml(formatDate(booking.endDate, lang))),
    row('Noches', String(nights)),
    row('Huéspedes', String(booking.guests)),
    row('Huésped', escapeHtml(booking.guestName)),
    row('Correo', `<a href="${escapeHtml(guestMailto)}" style="color:#0f172a">${escapeHtml(booking.email)}</a>`),
    whatsappDigits
      ? row('WhatsApp', `<a href="https://wa.me/${whatsappDigits}" style="color:#0f172a">${escapeHtml(booking.whatsapp)}</a>`)
      : '',
    booking.totalPrice == null ? '' : row('Total estimado', escapeHtml(`$${booking.totalPrice}`))
  ].join('');

  // Nothing internal (admin links, internal notes) goes in this email: a normal
  // Reply quotes the whole body back to the guest.
  const html = layout(
    'Nueva solicitud de reserva',
    'Se recibió una nueva solicitud a través del sitio web.',
    rows,
    `<a href="${escapeHtml(replyUrl)}" style="display:inline-block;background:#0f172a;color:#ffffff;text-decoration:none;font-weight:bold;padding:10px 18px;border-radius:8px">Responder al huésped</a>`
  );

  const text = [
    'Nueva solicitud de reserva',
    `Referencia: ${reference}`,
    `Propiedad: ${title}`,
    property.location ? `Ciudad: ${property.location}` : null,
    `Check-in: ${formatDate(booking.startDate, lang)}`,
    `Check-out: ${formatDate(booking.endDate, lang)}`,
    `Noches: ${nights}`,
    `Huéspedes: ${booking.guests}`,
    `Huésped: ${booking.guestName}`,
    `Correo: ${booking.email}`,
    whatsappDigits ? `WhatsApp: ${booking.whatsapp}` : null,
    booking.totalPrice == null ? null : `Total estimado: $${booking.totalPrice}`,
    '',
    `Responder al huésped: ${replyUrl}`
  ].filter((line) => line !== null).join('\n');

  return {
    subject: singleLine(`Nueva solicitud: ${title} · ${formatDate(booking.startDate, lang)} - ${formatDate(booking.endDate, lang)}`, 200),
    html,
    text
  };
};

const GUEST_COPY = {
  es: {
    subject: (title) => `Recibimos tu solicitud: ${title}`,
    heading: 'Recibimos tu solicitud de reserva',
    intro: (name) => `Hola ${escapeHtml(name)}, gracias por escribirnos. Esta es una copia de tu solicitud. Te contactaremos pronto para confirmar disponibilidad y tarifa.`,
    introText: (name) => `Hola ${name}, gracias por escribirnos. Esta es una copia de tu solicitud. Te contactaremos pronto para confirmar disponibilidad y tarifa.`,
    labels: { reference: 'Referencia', property: 'Propiedad', city: 'Ciudad', checkIn: 'Check-in', checkOut: 'Check-out', nights: 'Noches', guests: 'Huéspedes', whatsapp: 'WhatsApp' },
    contact: 'Si necesitas cambiar algo, escríbenos por WhatsApp:',
    footer: 'Este es un mensaje automático: por favor no respondas a este correo. Si no realizaste esta solicitud, puedes ignorarlo.',
    signature: 'Hospedaje Por Días'
  },
  en: {
    subject: (title) => `We received your request: ${title}`,
    heading: 'We received your booking request',
    intro: (name) => `Hi ${escapeHtml(name)}, thank you for contacting us. This is a copy of your request. We will contact you shortly to confirm availability and the rate.`,
    introText: (name) => `Hi ${name}, thank you for contacting us. This is a copy of your request. We will contact you shortly to confirm availability and the rate.`,
    labels: { reference: 'Reference', property: 'Property', city: 'City', checkIn: 'Check-in', checkOut: 'Check-out', nights: 'Nights', guests: 'Guests', whatsapp: 'WhatsApp' },
    contact: 'If you need to change anything, message us on WhatsApp:',
    footer: 'This is an automated message: please do not reply to this email. If you did not make this request, you can ignore it.',
    signature: 'Hospedaje Por Días'
  }
};

// Deliberately omits any price: totalPrice is computed by the browser and is
// not trustworthy enough to repeat in an email sent from our domain.
const buildGuestEmail = (booking, property, lang) => {
  const copy = GUEST_COPY[lang];
  const title = getPropertyTitle(property, lang);
  const nights = countNights(booking.startDate, booking.endDate);
  const reference = getReference(booking);
  const name = singleLine(booking.guestName, 80);

  const rows = [
    row(copy.labels.reference, escapeHtml(reference)),
    row(copy.labels.property, escapeHtml(title)),
    property.location ? row(copy.labels.city, escapeHtml(property.location)) : '',
    row(copy.labels.checkIn, escapeHtml(formatDate(booking.startDate, lang))),
    row(copy.labels.checkOut, escapeHtml(formatDate(booking.endDate, lang))),
    row(copy.labels.nights, String(nights)),
    row(copy.labels.guests, String(booking.guests)),
    booking.whatsapp ? row(copy.labels.whatsapp, escapeHtml(booking.whatsapp)) : ''
  ].join('');

  const contactDigits = String(process.env.CONTACT_WHATSAPP || '').replace(/\D/g, '');
  const contactUrl = contactDigits ? `https://wa.me/${contactDigits}` : '';
  const contactHtml = contactUrl
    ? `${escapeHtml(copy.contact)} <a href="${escapeHtml(contactUrl)}" style="color:#0f172a">${escapeHtml(contactUrl)}</a><br><br>`
    : '';

  const html = layout(copy.heading, copy.intro(name), rows, `${contactHtml}${escapeHtml(copy.footer)}<br><br>${escapeHtml(copy.signature)}`);

  const text = [
    copy.heading,
    '',
    copy.introText(name),
    '',
    `${copy.labels.reference}: ${reference}`,
    `${copy.labels.property}: ${title}`,
    property.location ? `${copy.labels.city}: ${property.location}` : null,
    `${copy.labels.checkIn}: ${formatDate(booking.startDate, lang)}`,
    `${copy.labels.checkOut}: ${formatDate(booking.endDate, lang)}`,
    `${copy.labels.nights}: ${nights}`,
    `${copy.labels.guests}: ${booking.guests}`,
    booking.whatsapp ? `${copy.labels.whatsapp}: ${booking.whatsapp}` : null,
    '',
    contactUrl ? `${copy.contact} ${contactUrl}` : null,
    copy.footer,
    copy.signature
  ].filter((line) => line !== null).join('\n');

  return { subject: singleLine(copy.subject(title), 200), html, text };
};

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Sends one email through Resend. Retries network errors, 429 and 5xx with
// exponential backoff; other 4xx errors (bad request, auth, unverified domain)
// are permanent and thrown immediately. The idempotency key guarantees a retry
// can never deliver the same email twice.
const sendEmail = async ({ to, from, subject, html, text, replyTo, headers, idempotencyKey }) => {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.warn('RESEND_API_KEY no está configurada: se omite el envío de correo.');
    return { skipped: true };
  }

  const payload = {
    from: from || process.env.MAIL_FROM || DEFAULT_FROM,
    to: [to],
    subject,
    html,
    text,
    ...(replyTo ? { reply_to: replyTo } : {}),
    ...(headers ? { headers } : {})
  };

  let lastError;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const { data } = await axios.post(RESEND_URL, payload, {
        headers: { Authorization: `Bearer ${apiKey}`, 'Idempotency-Key': idempotencyKey },
        timeout: 10000
      });
      return { id: data && data.id };
    } catch (err) {
      const status = err.response && err.response.status;
      const detail = (err.response && err.response.data && err.response.data.message) || err.message;
      lastError = new Error(`Resend${status ? ` ${status}` : ''}: ${singleLine(detail, 200)}`);

      const retryable = !status || status === 429 || status >= 500;
      if (!retryable || attempt === MAX_ATTEMPTS) break;
      // eslint-disable-next-line no-await-in-loop
      await wait(RETRY_BASE_MS * 2 ** (attempt - 1));
    }
  }

  throw lastError;
};

const recordFailure = async (booking, label, err) => {
  console.error(`Error enviando correo (${label}) para la solicitud ${booking._id}: ${err.message}`);
  try {
    await BookingRequest.updateOne(
      { _id: booking._id },
      { $set: { notifyError: singleLine(`${label}: ${err.message}`, 300) } }
    );
  } catch (dbErr) {
    console.error('No se pudo registrar el error de notificación:', dbErr.message);
  }
};

const notifyAdmin = async (booking, property) => {
  const to = process.env.NOTIFY_EMAIL_TO;
  if (!to) {
    console.warn('NOTIFY_EMAIL_TO no está configurada: se omite el correo de nueva solicitud.');
    return;
  }

  const email = buildAdminEmail(booking, property);
  const result = await sendEmail({
    to,
    ...email,
    replyTo: booking.email,
    idempotencyKey: `booking-${booking._id}-admin`
  });
  if (result.skipped) return;

  await BookingRequest.updateOne(
    { _id: booking._id, adminNotifiedAt: null },
    { $set: { adminNotifiedAt: new Date() } }
  );
};

const confirmToGuest = async (booking, property, lang) => {
  const recentCount = await BookingRequest.countDocuments({
    email: booking.email,
    createdAt: { $gte: new Date(Date.now() - DAY_MS) }
  });
  if (recentCount > GUEST_CONFIRMATIONS_PER_DAY) {
    console.warn(`Confirmación omitida para la solicitud ${booking._id}: demasiadas solicitudes recientes con el mismo correo.`);
    return;
  }

  const email = buildGuestEmail(booking, property, lang);
  // No Reply-To on purpose: this is a no-reply message. Auto-Submitted tells
  // mail systems it is automated, so auto-responders (e.g. out-of-office) skip it.
  const result = await sendEmail({
    to: booking.email,
    from: process.env.MAIL_FROM_NOREPLY || DEFAULT_NOREPLY_FROM,
    ...email,
    headers: { 'Auto-Submitted': 'auto-generated' },
    idempotencyKey: `booking-${booking._id}-guest`
  });
  if (result.skipped) return;

  await BookingRequest.updateOne(
    { _id: booking._id, guestConfirmedAt: null },
    { $set: { guestConfirmedAt: new Date() } }
  );
};

// Sends both emails for a freshly saved request. Never throws: the request is
// already saved and the guest already has their response, so a mail problem
// must only be logged and recorded on the request.
const notifyBookingCreated = async ({ booking, property, language }) => {
  const lang = language === 'en' ? 'en' : 'es';

  await Promise.allSettled([
    notifyAdmin(booking, property).catch((err) => recordFailure(booking, 'admin', err)),
    confirmToGuest(booking, property, lang).catch((err) => recordFailure(booking, 'guest', err))
  ]);
};

module.exports = {
  notifyBookingCreated,
  sendEmail,
  buildAdminEmail,
  buildGuestEmail,
  escapeHtml
};
