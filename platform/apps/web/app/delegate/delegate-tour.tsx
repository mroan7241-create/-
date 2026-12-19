'use client';

import { useEffect, useRef, useState } from 'react';
import { Globe } from 'lucide-react';
import { translate, type Locale, type Word } from './delegate-copy';
import styles from './delegate.module.css';

const steps: Array<{ selector: string; text: Word; opensMenu?: boolean; separateMenu?: boolean }> = [
  { selector: '#delegate-days', text: 'tourDays' },
  { selector: '[data-tour-open-route]', text: 'tourOpenRoute', opensMenu: true },
  { selector: '[data-tour-whatsapp]', text: 'tourWhatsApp', opensMenu: true, separateMenu: true },
  { selector: '[data-tour-actions]', text: 'tourActions', opensMenu: true },
  { selector: '[data-tour-support] summary', text: 'tourSupport' },
  { selector: '#delegate-tabs', text: 'tourTasks' },
];

export function DelegateLanguagePicker({ locale, onChange }: { locale: Locale; onChange: (value: Locale) => void }) {
  return <label className={styles.language}>
    <Globe size={17} aria-hidden="true" />
    <select aria-label={translate(locale)('language')} value={locale} onChange={(event) => onChange(event.target.value as Locale)}>
      <option value="ar" lang="ar">العربية</option>
      <option value="en" lang="en">English</option>
      <option value="ur" lang="ur">اردو</option>
    </select>
  </label>;
}

export function DelegateTour({ locale, onLocaleChange, close }: { locale: Locale; onLocaleChange: (value: Locale) => void; close: () => void }) {
  const [index, setIndex] = useState(-1);
  const [available, setAvailable] = useState(steps);
  const [bounds, setBounds] = useState<DOMRect[]>([]);
  const panelRef = useRef<HTMLElement>(null);
  const step = available[index];
  const t = translate(locale);

  useEffect(() => {
    if (!step) return;
    const target = document.querySelector<HTMLElement>(step.selector);
    if (!target) { setBounds([]); return; }
    const menu = step.opensMenu ? target.closest('details') : null;
    const wasOpen = menu?.open;
    if (menu) {
      menu.open = true;
      menu.dataset.tourActive = 'true';
    }
    const items = menu?.querySelector('[data-menu-content]');
    function refresh() {
      const anchor = target?.getBoundingClientRect();
      if (!anchor) return;
      const panel = items?.getBoundingClientRect();
      if (!panel) { setBounds([anchor]); return; }
      if (step.separateMenu) { setBounds([anchor, panel]); return; }
      const left = Math.min(anchor.left, panel.left);
      const top = Math.min(anchor.top, panel.top);
      setBounds([new DOMRect(left, top, Math.max(anchor.right, panel.right) - left, Math.max(anchor.bottom, panel.bottom) - top)]);
    }
    function position() {
      if (!target) return;
      const anchor = target.getBoundingClientRect();
      const panelTop = panelRef.current?.getBoundingClientRect().top ?? window.innerHeight;
      const menuEnd = items?.getBoundingClientRect().bottom ?? anchor.bottom;
      const inset = Math.max(56, Math.min(185, Math.round(window.innerHeight * .21), panelTop - (menuEnd - anchor.top) - 18));
      window.scrollBy({ top: anchor.top - inset, behavior: 'instant' });
      refresh();
    }
    position();
    refresh();
    const observer = new ResizeObserver(position);
    if (items) observer.observe(items);
    if (panelRef.current) observer.observe(panelRef.current);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', refresh, { passive: true });
    return () => {
      if (menu) {
        delete menu.dataset.tourActive;
        menu.open = wasOpen === true;
      }
      observer.disconnect();
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', refresh);
    };
  }, [step, locale]);

  function advance() {
    if (index === -1) {
      setAvailable(steps.filter(({ selector }) => document.querySelector(selector)));
      setIndex(0);
    } else if (index === available.length - 1) close();
    else setIndex(index + 1);
  }
  const last = index === available.length - 1;
  const padding = bounds.length > 1 ? 2 : 4;
  const spotlights = step ? bounds.map((box) => ({
    left: box.left - padding, top: box.top - padding,
    width: box.width + padding * 2, height: box.height + padding * 2,
  })) : [];
  // Return to the origin after tracing each cutout so the shade only covers the surrounding page.
  const cutouts = spotlights.map(({ left, top, width, height }) =>
    `${left}px ${top}px, ${left}px ${top + height}px, ${left + width}px ${top + height}px, ${left + width}px ${top}px, ${left}px ${top}px, 0 0`);
  const clipPath = cutouts.length
    ? `polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0, ${cutouts.join(', ')})`
    : undefined;
  return <div className={styles.tourOverlay} onKeyDown={(event) => { if (event.key === 'Escape') close(); }}>
    <div className={styles.tourShade} style={{ clipPath }} aria-hidden="true" />
    {spotlights.map((box, index) => <div key={index} aria-hidden="true" className={styles.spotlight} style={box} />)}
    <section ref={panelRef} className={styles.tourPanel} role="dialog" aria-labelledby="delegate-tour-title">
      <div className={styles.tourHeading}>
        <h2 id="delegate-tour-title">{t('tour')}</h2>
        <DelegateLanguagePicker locale={locale} onChange={onLocaleChange} />
        {step && <bdi>{index + 1} / {available.length}</bdi>}
      </div>
      <p aria-live="polite">{t(step?.text ?? 'tourLanguage')}</p>
      <div className={styles.actions}>
        <button type="button" className={styles.primary} autoFocus onClick={advance}>{t(last ? 'finishTour' : step ? 'nextStep' : 'startTour')}</button>
        <button type="button" className={styles.quiet} onClick={close}>{t('skipTour')}</button>
      </div>
    </section>
  </div>;
}
