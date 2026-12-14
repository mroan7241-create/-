import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import request from 'supertest';
import { Prisma, prisma } from '@alzad/db';
import { createTestApp } from './utils/bootstrap';
import { loginAs } from './utils/node2-fixtures';
import { seedNode3Fixtures, uniquePhone } from './utils/node3-fixtures';
import { seedTestFixtures } from './utils/fixtures';
import { LOCATION_NOTICE } from '../src/modules/beneficiaries/delivery-location.util';

describe('Delivery location pilot', () => {
  it('downloads, previews and saves only locations within the test association', async () => {
    const { app } = await createTestApp();
    try {
      const fx = await seedNode3Fixtures();
      const testAccount = await prisma.account.findFirstOrThrow({ where: { email: fx.assocBEmail } });
      await prisma.association.update({ where: { id: fx.associationBId }, data: { name: 'جمعية تجربة' } });
      const application = await prisma.associationApplication.create({
        data: { publicCode: 'APP-000328', name: 'جمعية تجربة', category: 'جمعية خيرية', region: 'الرياض', city: 'الرياض', phone: uniquePhone(), contactName: 'اختبار محلي' },
      });
      await prisma.projectParticipation.create({
        data: { associationId: fx.associationBId, applicationId: application.id, status: 'ACTIVE', activationBasis: 'AGREEMENT_COMPLETED', agreements: { create: { version: 1, templateVersion: 'TEST', status: 'SIGNED', fullyExecutedAt: new Date(), createdById: testAccount.id } } },
      });
      const makeBeneficiary = (publicCode: string, associationId: string) => prisma.beneficiary.create({
        data: { publicCode, associationId, name: 'اسم مشترك للاختبار', region: 'الرياض', city: 'الرياض', district: 'حي اختبار', phone: uniquePhone(), familyCount: 3, maritalStatus: 'أرملة' },
      });
      const first = await makeBeneficiary('BEN-TEST-LOC-1', fx.associationBId);
      const second = await makeBeneficiary('BEN-TEST-LOC-2', fx.associationBId);
      const outside = await makeBeneficiary('BEN-TEST-LOC-3', fx.associationAId);
      const cookie = await loginAs(app, fx.assocBEmail, fx.assocBPassword);
      const other = await loginAs(app, fx.assocAEmail, fx.assocAPassword);
      const http = request(app.getHttpServer());
      const path = '/api/v1/beneficiaries/delivery-locations';

      await http.get(path).set('Cookie', other).expect(403);
      const list = await http.get(path).set('Cookie', cookie).expect(200);
      expect(list.body.map((r: { id: string }) => r.id)).toEqual([first.id, second.id]);

      const link = 'https://www.google.com/maps/search/?api=1&query=24.5%2C46.6';
      const point = await http.post(path + '/preview').set('Cookie', cookie).send({ link }).expect(201);
      expect(point.body).toEqual({ lat: 24.5, lng: 46.6 });
      await http.post(path + '/preview').set('Cookie', cookie).send({ link: 'https://www.google.com/maps/@24.5,46.6,15z' }).expect(400);
      const body = { ...point.body, source: 'MAP', version: null, opId: randomUUID() };
      const invalid = await http.patch(path + '/' + first.id).set('Cookie', cookie).send({ ...body, opId: 'web-too-short' }).expect(400);
      expect(invalid.body.error.message).toContain('تعذّر التحقق من طلب الحفظ');
      const oldTab = { ...body, opId: 'web-mj6oc7a1-n0ug258a' };
      await http.patch(path + '/' + outside.id).set('Cookie', cookie).send(oldTab).expect(404);
      await http.patch(path + '/' + first.id).set('Cookie', cookie).send(oldTab).expect(200);
      await http.patch(path + '/' + first.id).set('Cookie', cookie).send(oldTab).expect(200);

      const response = await http.get(path + '/template.xlsx').set('Cookie', cookie).buffer(true).parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      }).expect(200);
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(response.body);
      const sheet = workbook.worksheets[0];
      expect(sheet.views[0].rightToLeft).toBe(true);
      expect(sheet.rowCount).toBe(2);
      expect(sheet.getCell('A2').text).toBe(second.publicCode);
      sheet.getCell('D2').value = { text: 'دبوس المنزل', hyperlink: link };
      sheet.addRow([outside.publicCode, '', '', link]);
      sheet.addRow([first.publicCode, '', '', link]);
      sheet.addRow([second.publicCode, second.name, second.phone]);
      const preview = await http.post(path + '/preview-xlsx').set('Cookie', cookie)
        .attach('file', Buffer.from(await workbook.xlsx.writeBuffer()), 'locations.xlsx').expect(201);
      expect(preview.body).toEqual([
        expect.objectContaining({ row: 2, status: 'ready', id: second.id, lat: 24.5, lng: 46.6 }),
        expect.objectContaining({ row: 3, status: 'invalid', error: expect.any(String) }),
        expect.objectContaining({ row: 4, status: 'already_saved', error: expect.any(String) }),
        expect.objectContaining({ row: 5, status: 'empty', code: second.publicCode, error: expect.any(String) }),
      ]);
      expect((await prisma.beneficiary.findUniqueOrThrow({ where: { id: second.id } })).latitude).toBeNull();
      const { lat, lng, version } = preview.body[0];
      const bulk = { lat, lng, version, source: 'IMPORT', opId: randomUUID() };
      await http.patch(path + '/' + second.id).set('Cookie', cookie).send(bulk).expect(200);
      await http.patch(path + '/' + second.id).set('Cookie', cookie).send(bulk).expect(200);
      await http.patch(path + '/' + second.id).set('Cookie', cookie).send({ ...bulk, opId: randomUUID() }).expect(409);
      const stored = await prisma.beneficiary.findUniqueOrThrow({ where: { id: second.id } });
      expect([stored.name, stored.phone, Number(stored.latitude), stored.locationSource]).toEqual([second.name, second.phone, 24.5, 'IMPORT']);

      const otherAccount = await prisma.account.findFirstOrThrow({ where: { email: fx.assocAEmail } });
      await prisma.projectParticipation.create({
        data: { associationId: fx.associationAId, status: 'EXECUTING', activationBasis: 'LEGACY_MIGRATION', agreements: { create: { version: 1, templateVersion: 'TEST', status: 'SIGNED', fullyExecutedAt: new Date(), createdById: otherAccount.id } } },
      });
      // القرار المعتمد: الموقع مرحلة تحضيرية، فتظهر الأسرة المستهدفة دون اعتماد ولا تخصيص جهاز.
      const targeted = await http.get(path).set('Cookie', other).expect(200);
      expect(targeted.body).toEqual([expect.objectContaining({ id: outside.id, latitude: null })]);
      expect(await prisma.deviceUnit.count({ where: { associationId: fx.associationAId } })).toBe(0);
      expect((await prisma.beneficiary.findUniqueOrThrow({ where: { id: outside.id } })).reviewStatus).toBe('UNDER_REVIEW');

      const pending = await http.get('/api/v1/dashboard/association').set('Cookie', other).expect(200);
      expect(pending.body).toMatchObject({ deliveryLocationsRequired: true, deliveryLocationsPending: 1 });

      // تطابق النطاق بين البطاقة والصفحة وملف Excel، مع ظهور التنبيه المعتمد في الملف.
      const sheetFor = async (cookie: string) => {
        const file = await http.get(path + '/template.xlsx').set('Cookie', cookie).buffer(true).parse((res, cb) => {
          const chunks: Buffer[] = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('end', () => cb(null, Buffer.concat(chunks)));
        }).expect(200);
        const book = new ExcelJS.Workbook();
        await book.xlsx.load(file.body);
        return book.worksheets[0];
      };
      const targetedSheet = await sheetFor(other);
      expect(targetedSheet.rowCount - 1).toBe(pending.body.deliveryLocationsPending);
      expect(targetedSheet.getCell('A2').text).toBe(outside.publicCode);
      expect(targetedSheet.getCell('E1').text).toBe(LOCATION_NOTICE);
      expect(['A1', 'B1', 'C1', 'D1'].map(cell => targetedSheet.getCell(cell).text))
        .toEqual(['رقم المستفيد', 'اسم المستفيد', 'رقم الجوال', 'رابط خرائط Google']);

      // الملف نفسه يبقى مقبولًا في الاستيراد رغم خانة التنبيه.
      targetedSheet.getCell('D2').value = {
        formula: 'HYPERLINK("https://www.google.com.sa/maps/search/24.5,46.6","دبوس المنزل")',
        result: 'دبوس المنزل',
      };
      const roundTrip = await http.post(path + '/preview-xlsx').set('Cookie', other)
        .attach('file', Buffer.from(await targetedSheet.workbook.xlsx.writeBuffer()), 'locations.xlsx').expect(201);
      expect(roundTrip.body).toEqual([expect.objectContaining({ row: 2, id: outside.id, lat: 24.5, lng: 46.6 })]);

      await http.patch(path + '/' + outside.id).set('Cookie', other).send({ ...body, opId: randomUUID() }).expect(200);
      const saved = await prisma.beneficiary.findUniqueOrThrow({ where: { id: outside.id } });
      expect([Number(saved.latitude), saved.reviewStatus]).toEqual([24.5, 'UNDER_REVIEW']);

      // بعد الاكتمال يبقى الإجراء متاحًا للمراجعة والتصحيح، والموقع المحفوظ محمي من الاستيراد.
      const completed = await http.get('/api/v1/dashboard/association').set('Cookie', other).expect(200);
      expect(completed.body).toMatchObject({ deliveryLocationsRequired: true, deliveryLocationsPending: 0 });
      expect((await sheetFor(other)).rowCount).toBe(1);
      const guarded = await http.post(path + '/preview-xlsx').set('Cookie', other)
        .attach('file', Buffer.from(await targetedSheet.workbook.xlsx.writeBuffer()), 'locations.xlsx').expect(201);
      expect(guarded.body).toEqual([expect.objectContaining({ row: 2, error: expect.any(String) })]);
      expect(Number((await prisma.beneficiary.findUniqueOrThrow({ where: { id: outside.id } })).latitude)).toBe(24.5);

      // المرفوض نهائيًا والمؤرشف خارج النطاق، وجمعية بلا مستهدفين لا يظهر لها الإجراء.
      await prisma.beneficiary.update({ where: { id: outside.id }, data: { reviewStatus: 'REJECTED' } });
      expect((await http.get(path).set('Cookie', other).expect(200)).body).toEqual([]);
      const none = await http.get('/api/v1/dashboard/association').set('Cookie', other).expect(200);
      expect(none.body).toMatchObject({ deliveryLocationsRequired: false, deliveryLocationsPending: 0 });
      await prisma.beneficiary.update({ where: { id: outside.id }, data: { reviewStatus: 'UNDER_REVIEW', archivedAt: new Date() } });
      expect((await http.get(path).set('Cookie', other).expect(200)).body).toEqual([]);

      // عزل البيانات: لا تظهر أسر الجمعية الأخرى ولا تُحفظ مواقعها.
      expect((await http.get(path).set('Cookie', cookie).expect(200)).body.map((r: { id: string }) => r.id))
        .toEqual([first.id, second.id]);
      await http.patch(path + '/' + outside.id).set('Cookie', cookie).send({ ...body, opId: randomUUID() }).expect(404);

      const base = await seedTestFixtures();
      const admin = await loginAs(app, base.adminEmail, base.adminPassword);
      const adminAccount = await prisma.account.findFirstOrThrow({ where: { email: base.adminEmail }, select: { id: true } });
      await prisma.beneficiary.update({ where: { id: outside.id }, data: { archivedAt: null } });
      await makeBeneficiary('BEN-TEST-LOC-4', fx.associationAId);
      for (const deviceType of ['OVEN', 'REFRIGERATOR'] as const) {
        const need = await prisma.beneficiaryNeed.create({ data: {
          publicCode: `NED-TEST-LOC-${deviceType}`, associationId: fx.associationAId, beneficiaryId: outside.id, deviceType, decisionStatus: 'APPROVED',
        } });
        const device = await prisma.deviceUnit.create({ data: {
          publicCode: `DEV-TEST-LOC-${deviceType}`, associationId: fx.associationAId, deviceType, status: 'ALLOCATED', currentLocationType: 'WAREHOUSE',
        } });
        await prisma.deviceAllocation.create({ data: {
          deviceId: device.id, beneficiaryNeedId: need.id, beneficiaryId: outside.id, associationId: fx.associationAId,
        } });
      }
      await prisma.escalationCase.create({ data: {
        associationId: fx.associationAId, createdById: otherAccount.id, category: 'مواقع التسليم',
        severity: 'LOW', description: 'بلاغ تجريبي عن رابط موقع', requestedAction: 'المراجعة',
      } });
      const trackingPath = '/api/v1/dashboard/admin/delivery-locations';
      await http.get(trackingPath).set('Cookie', other).expect(403);
      const tracking = await http.get(trackingPath).set('Cookie', admin).expect(200);
      expect(tracking.headers['cache-control']).toBe('private, no-store');
      expect(tracking.body.associations).toContainEqual(expect.objectContaining({
        id: fx.associationAId,
        allocated: { total: 1, saved: 1, lastSavedAt: expect.any(Number) },
        targeted: { total: 2, saved: 1, lastSavedAt: expect.any(Number) },
        report: 'بلاغ تجريبي عن رابط موقع',
      }));
      expect(tracking.body.associations.map((row: { id: string }) => row.id)).not.toContain(fx.associationBId);
      expect(JSON.stringify(tracking.body)).not.toContain(outside.phone);
      await prisma.account.update({ where: { id: adminAccount.id }, data: { adminFullAccess: false, adminPermissions: ['deliveries.read'] } });
      const restricted = await http.get(trackingPath).set('Cookie', admin).expect(200);
      expect(restricted.body.canReadReports).toBe(false);
      expect(restricted.body.associations.find((row: { id: string }) => row.id === fx.associationAId).report).toBeNull();
      await prisma.account.update({ where: { id: adminAccount.id }, data: { adminApplicationScope: { regionCodes: ['0002'] } } });
      const region = await http.get(trackingPath).set('Cookie', admin).expect(200);
      expect(region.body.associations.map((row: { id: string }) => row.id)).not.toContain(fx.associationAId);
      await prisma.account.update({ where: { id: adminAccount.id }, data: { adminPermissions: ['dashboard.read'] } });
      await http.get(trackingPath).set('Cookie', admin).expect(403);
      await prisma.account.update({ where: { id: adminAccount.id }, data: { adminFullAccess: true, adminPermissions: [], adminApplicationScope: Prisma.DbNull } });

    } finally {
      await app.close();
      await prisma.$disconnect();
    }
  });
});
