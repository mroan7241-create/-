import ExcelJS from 'exceljs';
import type { Prisma } from '@alzad/db';
import { ApiError } from '../../common/api-error';

const HEADERS = ['رقم المستفيد', 'اسم المستفيد', 'رقم الجوال', 'رابط خرائط Google'];
/** تنبيه خارج الأعمدة الأربعة التي يقرأها الاستيراد، فلا يؤثر على توافق الملف. */
export const LOCATION_NOTICE = 'تسجيل موقع المستفيد إجراء تحضيري لتسهيل عمليات التسليم، ولا يعني اعتماد استحقاقه أو تخصيص جهاز له.';
export const LOCATION_FILE_LIMIT = 1024 * 1024;
export const LOCATION_ROWS_LIMIT = 100;

export const locationTestAssociation = (name?: string | null, applicationCode?: string | null) =>
  name === 'جمعية تجربة' && applicationCode === 'APP-000328';

export const locationCollectionOpen = (status?: string | null) => status === 'ACTIVE' || status === 'EXECUTING';

export function deliveryLocationCohort(associationId: string, demo: boolean): Prisma.BeneficiaryWhereInput {
  const base: Prisma.BeneficiaryWhereInput = { associationId, archivedAt: null };
  if (demo) return base;
  return {
    ...base,
    // مرحلة تحضيرية: الموقع يُجمع لكل أسرة مسجلة لدى الجمعية المشاركة، عدا المرفوضة
    // نهائيًا والمؤرشفة. لا يشترط اعتماد الأسرة ولا وجود تخصيص جهاز فعلي لها.
    reviewStatus: { not: 'REJECTED' },
    association: { status: 'ACTIVE', archivedAt: null, participation: { is: { status: { in: ['ACTIVE', 'EXECUTING'] } } } },
  };
}

export async function deliveryLocationWorkbook(rows: { publicCode: string; name: string; phone: string }[]) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('مواقع التسليم', { views: [{ rightToLeft: true, state: 'frozen', ySplit: 1 }] });
  sheet.columns = HEADERS.map((header, index) => ({ header, width: [20, 36, 22, 65][index] }));
  const header = sheet.getRow(1);
  header.height = 27;
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF781539' } };
  header.font = { name: 'Arial', bold: true, color: { argb: 'FFFFFFFF' } };
  const notice = header.getCell(5);
  notice.value = LOCATION_NOTICE;
  notice.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF2DA' } };
  notice.font = { name: 'Arial', size: 10, bold: false, color: { argb: 'FF5B4636' } };
  notice.alignment = { vertical: 'middle', horizontal: 'right', wrapText: true };
  sheet.getColumn(5).width = 72;
  for (const row of rows) {
    const cells = sheet.addRow([row.publicCode, row.name, row.phone, '']);
    cells.height = 22;
    cells.getCell(4).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF2DA' } };
  }
  sheet.getColumn(3).numFmt = '@';
  sheet.getColumn(4).numFmt = '@';
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

export async function readDeliveryLocationWorkbook(buffer: Buffer) {
  const workbook = new ExcelJS.Workbook();
  if (buffer.length > LOCATION_FILE_LIMIT) throw new ApiError('LOCATION_FILE_SIZE', 'حجم الملف يتجاوز 1 ميجابايت', 400);
  try {
    await workbook.xlsx.load(buffer as unknown as ExcelJS.Buffer);
  } catch {
    throw new ApiError('LOCATION_FILE_INVALID', 'اختر ملف Excel صالحًا بصيغة .xlsx', 400);
  }
  const sheet = workbook.worksheets[0];
  if (!sheet || HEADERS.some((header, i) => sheet.getRow(1).getCell(i + 1).text.trim() !== header)) {
    throw new ApiError('LOCATION_FILE_HEADERS', 'نزّل قالب مواقع التسليم وحافظ على عناوين الأعمدة', 400);
  }
  if (sheet.rowCount > LOCATION_ROWS_LIMIT + 1) throw new ApiError('LOCATION_FILE_ROWS', 'الحد الأقصى 100 صف في الدفعة', 400);
  const rows: { row: number; code: string; link: string }[] = [];
  sheet.eachRow((row, number) => {
    if (number === 1) return;
    const value = row.getCell(4).value;
    const link = typeof value === 'string' ? value.trim()
      : value && typeof value === 'object' && 'hyperlink' in value ? value.hyperlink.trim()
      : value ? row.getCell(4).text.trim() : '';
    if (link) rows.push({ row: number, code: row.getCell(1).text.trim(), link });
  });
  return rows;
}

const MAP_HOSTS = new Set(['google.com', 'www.google.com', 'maps.google.com']);
const badPoint = () => new ApiError('LOCATION_PIN_REQUIRED', 'ألصق رابط دبوس يحدد مدخل المنزل في خرائط Google', 400);
const coordinates = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/;

function allowedMapsUrl(value: string) {
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port) throw badPoint();
  if (url.hostname === 'maps.app.goo.gl' && /^\/[\w-]+\/?$/.test(url.pathname)) return url;
  if (url.hostname === 'goo.gl' && /^\/maps\/[\w-]+\/?$/.test(url.pathname)) return url;
  if (MAP_HOSTS.has(url.hostname) && (url.hostname === 'maps.google.com' || /^\/maps(?:\/|$)/.test(url.pathname))) return url;
  throw badPoint();
}

export async function resolveDeliveryPoint(link: string, batchSignal?: AbortSignal) {
  if (link.length > 2048) throw badPoint();
  let url = allowedMapsUrl(link);
  const timeout = AbortSignal.timeout(4500);
  const signal = batchSignal ? AbortSignal.any([timeout, batchSignal]) : timeout;
  for (let redirect = 0; !MAP_HOSTS.has(url.hostname); redirect++) {
    if (redirect === 3) throw badPoint();
    const response = await fetch(url, { redirect: 'manual', signal });
    const next = response.headers.get('location');
    await response.body?.cancel();
    if (response.status < 300 || response.status >= 400 || !next) throw badPoint();
    url = allowedMapsUrl(new URL(next, url).href);
  }
  // Only accept explicit pin coordinates. The @lat,lng segment is a camera center.
  const address = url.searchParams.get('query') ?? url.searchParams.get('q') ?? '';
  const path = decodeURIComponent(url.pathname);
  const marker = coordinates.exec(address.trim())
    ?? coordinates.exec(/^\/maps\/place\/([^/]+)/.exec(path)?.[1] ?? '')
    ?? (path.startsWith('/maps/place/') ? /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)(?:!|\/|$)/.exec(path) : null);
  if (!marker) throw badPoint();
  const lat = Number(marker[1]);
  const lng = Number(marker[2]);
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) throw badPoint();
  return { lat, lng };
}
