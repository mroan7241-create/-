import Link from 'next/link';
import { Building2, Check, ClipboardList, Info } from 'lucide-react';
import type { associationNextAction } from './next-action';
import styles from './action-card.module.css';

export function AssociationActionCard({ action }: { action: ReturnType<typeof associationNextAction> }) {
  return (
    <section className={styles.card} aria-labelledby="association-action-card-title">
      <header className={styles.header}>
        <span className={styles.headerIcon}><ClipboardList size={22} aria-hidden="true" /></span>
        <div>
          <h2 id="association-action-card-title">بطاقة الإجراءات</h2>
          <p>تابعوا هنا مستجدات المشروع</p>
        </div>
      </header>

      {action.kind === 'supplierBid' && (
        <dl className={styles.requirement}>
          <div>
            <dt><Info size={18} aria-hidden="true" />المطلوب من جمعيتكم</dt>
            <dd>لا يلزمكم أي إجراء حاليًا</dd>
          </div>
        </dl>
      )}

      <div className={styles.stage}>
        <p className={styles.stageLabel}>
          {action.kind === 'supplierBid' ? 'الإجراء الجاري' : 'الإجراء المطلوب'}
        </p>
        <h3>{action.title}</h3>
        <dl className={styles.owner}>
          <div>
            <dt><Building2 size={15} aria-hidden="true" />المسؤول عن التنفيذ</dt>
            <dd>{action.owner}</dd>
          </div>
        </dl>
        {action.kind === 'task' && (
          <>
            <p className={styles.detail}>{action.detail}</p>
            <Link href={action.href} className="association-primary-action">{action.label}</Link>
          </>
        )}
      </div>

      <dl className={styles.previous}>
        <div>
          <dt><Check size={16} aria-hidden="true" />الإجراء السابق المكتمل</dt>
          <dd>{action.completed}</dd>
        </div>
      </dl>
    </section>
  );
}
