import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import request from 'supertest';
import { prisma } from '@alzad/db';
import { createTestApp } from './utils/bootstrap';
import { loginAs } from './utils/node2-fixtures';
import { seedNode3Fixtures, uniquePhone } from './utils/node3-fixtures';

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
      await http.patch(path + '/' + outside.id).set('Cookie', cookie).send(body).expect(404);
      await http.patch(path + '/' + first.id).set('Cookie', cookie).send(body).expect(200);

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
      const preview = await http.post(path + '/preview-xlsx').set('Cookie', cookie)
        .attach('file', Buffer.from(await workbook.xlsx.writeBuffer()), 'locations.xlsx').expect(201);
      expect(preview.body).toEqual([
        expect.objectContaining({ row: 2, id: second.id, lat: 24.5, lng: 46.6 }),
        expect.objectContaining({ row: 3, error: expect.any(String) }),
        expect.objectContaining({ row: 4, error: expect.any(String) }),
      ]);
      expect((await prisma.beneficiary.findUniqueOrThrow({ where: { id: second.id } })).latitude).toBeNull();
      const { lat, lng, version } = preview.body[0];
      const bulk = { lat, lng, version, source: 'IMPORT', opId: randomUUID() };
      await http.patch(path + '/' + second.id).set('Cookie', cookie).send(bulk).expect(200);
      await http.patch(path + '/' + second.id).set('Cookie', cookie).send({ ...bulk, opId: randomUUID() }).expect(409);
      const stored = await prisma.beneficiary.findUniqueOrThrow({ where: { id: second.id } });
      expect([stored.name, stored.phone, Number(stored.latitude), stored.locationSource]).toEqual([second.name, second.phone, 24.5, 'IMPORT']);

      const otherAccount = await prisma.account.findFirstOrThrow({ where: { email: fx.assocAEmail } });
      await prisma.projectParticipation.create({
        data: { associationId: fx.associationAId, status: 'EXECUTING', activationBasis: 'LEGACY_MIGRATION', agreements: { create: { version: 1, templateVersion: 'TEST', status: 'SIGNED', fullyExecutedAt: new Date(), createdById: otherAccount.id } } },
      });
      const beforeAllocation = await http.get(path).set('Cookie', other).expect(200);
      expect(beforeAllocation.body).toEqual([]);
      await http.patch(path + '/' + outside.id).set('Cookie', other).send({ ...body, opId: randomUUID() }).expect(404);

      await prisma.beneficiary.update({ where: { id: outside.id }, data: { reviewStatus: 'APPROVED' } });
      const need = await prisma.beneficiaryNeed.create({
        data: { publicCode: 'NEED-TEST-LOC-1', beneficiaryId: outside.id, associationId: outside.associationId, deviceType: 'REFRIGERATOR', decisionStatus: 'APPROVED' },
      });
      const device = await prisma.deviceUnit.create({
        data: { publicCode: 'DEV-TEST-LOC-1', associationId: outside.associationId, deviceType: 'REFRIGERATOR', status: 'ALLOCATED', currentLocationType: 'WAREHOUSE' },
      });
      const allocation = await prisma.deviceAllocation.create({
        data: { beneficiaryId: outside.id, associationId: outside.associationId, beneficiaryNeedId: need.id, deviceId: device.id },
      });
      const assigned = await http.get(path).set('Cookie', other).expect(200);
      expect(assigned.body).toEqual([expect.objectContaining({ id: outside.id, latitude: null })]);
      const dashboard = await http.get('/api/v1/dashboard/association').set('Cookie', other).expect(200);
      expect(dashboard.body).toMatchObject({ deliveryLocationsRequired: true, deliveryLocationsPending: 1 });

      await prisma.deviceAllocation.update({ where: { id: allocation.id }, data: { status: 'RELEASED', releasedAt: new Date() } });
      await http.patch(path + '/' + outside.id).set('Cookie', other).send({ ...body, opId: randomUUID() }).expect(404);
      const afterRelease = await http.get('/api/v1/dashboard/association').set('Cookie', other).expect(200);
      expect(afterRelease.body).toMatchObject({ deliveryLocationsRequired: false, deliveryLocationsPending: 0 });

    } finally {
      await app.close();
      await prisma.$disconnect();
    }
  });
});
