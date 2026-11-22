import Link from 'next/link';
import { Building2, Check, ClipboardList, Info } from 'lucide-react';
import type { associationNextAction, associationProjectStage } from './next-action';
import styles from './action-card.module.css';

export function AssociationActionCard({
  action,
  projectStage,
}: {
  action: ReturnType<typeof associationNextAction>;
  projectStage: ReturnType<typeof associationProjectStage>;
}) {
  const currentStage = projectStage ?? action;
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
          {projectStage || action.kind === 'supplierBid' ? 'الإجراء الجاري' : 'الإجراء المطلوب'}
        </p>
        <h3>{currentStage.title}</h3>
        <dl className={styles.owner}>
          <div>
            <dt><Building2 size={15} aria-hidden="true" />المسؤول عن التنفيذ</dt>
            <dd>{currentStage.owner}</dd>
          </div>
        </dl>
        {action.kind === 'task' && !projectStage && (
          <>
            <p className={styles.detail}>{action.detail}</p>
            <Link href={action.href} className="association-primary-action">{action.label}</Link>
          </>
        )}
      </div>

      {projectStage && action.kind === 'task' && (
        <section className={styles.localAction} aria-labelledby="association-local-action-title">
          <p className={styles.stageLabel}>متابعة الجمعية</p>
          <h4 id="association-local-action-title">{action.title}</h4>
          <p className={styles.detail}>{action.detail}</p>
          <Link href={action.href} className="association-primary-action">{action.label}</Link>
        </section>
      )}

      <dl className={styles.previous}>
        <div>
          <dt><Check size={16} aria-hidden="true" />الإجراء السابق المكتمل</dt>
          <dd>{action.completed}</dd>
        </div>
      </dl>
    </section>
  );
}
