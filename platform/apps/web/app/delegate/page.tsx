'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import Image from 'next/image';
import { CalendarDays, Check, ChevronDown, CircleHelp, ClipboardList, Clock3, ClockArrowUp, LocateFixed, LogOut, MapPin, Navigation, Package, Phone, Route, TriangleAlert } from 'lucide-react';
import { ApiClientError, apiFetch, confirmHandover, getDelivery, getDeliveryProofUrl, logout, resumeDeferredDelivery, type DeliveryMissionSummary, type Paginated } from '../lib/api';
import { useRoleGuard } from '../lib/use-role-guard';
import { finishLogout } from '../lib/logout-flow';
import { riyadhDate } from '../lib/business-date';
import { buildGoogleMapsSegments, mapsDirections, mapsPin, orderScheduledStops, saudiWhatsAppNumber, validPoint, type RoutePoint } from './delegate-route';
import { deviceLabel, initialDelegateLocale, locales, statusLabel, translate, type Locale, type Word } from './delegate-copy';
import { MissionDialog, type DialogAction } from './mission-dialog';
import { DelegateLanguagePicker, DelegateTour } from './delegate-tour';
import styles from './delegate.module.css';

type Mission = DeliveryMissionSummary;
type Tab = 'route' | 'tasks' | 'history';
type View = 'home' | Tab;
type Day = 'today' | 'tomorrow' | 'other';
type Portal = { active: Paginated<Mission>; history: Paginated<Mission>; route?: { items: Mission[]; total: number; limit: number } };
const tabs = [{ key: 'route', icon: Route }, { key: 'tasks', icon: ClipboardList }, { key: 'history', icon: ClockArrowUp }] as const;
const pointFor = ({ beneficiary }: Mission) => validPoint(beneficiary.latitude, beneficiary.longitude);
const routablePoint = (mission: Mission) => saudiWhatsAppNumber(mission.beneficiary.phone) ? pointFor(mission) : null;
const localeStorage = 'alzad.delegate.locale';
const tourStorage = 'alzad.delegate.tour.v5';
type CardAction = DialogAction | 'accept' | 'resume';
const actionExplanations: Partial<Record<CardAction, Word>> = {
  deliver: 'tourDeliver', reschedule: 'tourReschedule', fail: 'tourFail', updatePin: 'tourPin',
  accept: 'tourAccept', decline: 'tourDecline', resume: 'tourResume', return: 'tourReturn',
};

export default function DelegatePortalPage() {
  const { user } = useRoleGuard(['DELEGATE']);
  const router = useRouter();
  const [now, setNow] = useState(() => Date.now());
  const businessDay = riyadhDate(new Date(now));
  const [locale, setLocale] = useState<Locale>('ar');
  const [localeReady, setLocaleReady] = useState(false);
  const [tab, setTab] = useState<View>('home');
  const sectionOpen = tab !== 'home';
  const [day, setDay] = useState<Day>('today');
  const [otherDate, setOtherDate] = useState('');
  const [activePage, setActivePage] = useState(1);
  const [historyPage, setHistoryPage] = useState(1);
  const routeKey = day === 'other' ? otherDate : day;
  const [data, setData] = useState<{ portal: Portal; routeKey: string; activePage: number; historyPage: number }>();
  const [feedback, setFeedback] = useState<Word>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [locating, setLocating] = useState(false);
  const [origin, setOrigin] = useState<RoutePoint>();
  const [dialog, setDialog] = useState<{ action: DialogAction; mission: Mission }>();
  const [tour, setTour] = useState(false);
  const [offline, setOffline] = useState(false);
  const request = useRef<AbortController | null>(null);
  const initialTour = useRef(false);
  const t = translate(locale);
  const fmt = new Intl.NumberFormat(locales[locale], { maximumFractionDigits: 1 });
  const formattedDate = new Intl.DateTimeFormat(locales[locale], {
    weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Riyadh',
  });

  useEffect(() => {
    function restoreView() {
      const section = tabs.find(({ key }) => window.location.hash === '#' + key);
      setTab(section?.key ?? 'home');
      setFeedback(undefined);
      setTour(false);
      setDialog(undefined);
    }
    if (!window.location.hash && new URLSearchParams(window.location.search).get('tour') === '1') {
      window.history.replaceState(null, '', window.location.pathname + window.location.search + '#route');
    }
    restoreView();
    window.addEventListener('popstate', restoreView);
    return () => window.removeEventListener('popstate', restoreView);
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    let saved = null;
    try { saved = localStorage.getItem(localeStorage); } catch { /* private browser */ }
    setLocale(initialDelegateLocale(saved, navigator.languages?.length ? navigator.languages : [navigator.language]));
    setLocaleReady(true);
  }, []);
  useEffect(() => {
    if (!user || !localeReady) return;
    const root = document.documentElement;
    const { dir, lang } = root;
    root.dir = locale === 'en' ? 'ltr' : 'rtl';
    root.lang = locale;
    return () => { root.dir = dir; root.lang = lang; };
  }, [locale, localeReady, user]);

  const load = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoadFailed(false);
    try {
      const dateQuery = day === 'other' ? (routeKey ? `&routeDate=${encodeURIComponent(routeKey)}` : '') : `&routeDay=${day}`;
      const portal = await apiFetch<Portal>(`/deliveries/delegate-portal?activePage=${activePage}&historyPage=${historyPage}&pageSize=12${dateQuery}`, { signal: controller.signal });
      if (!controller.signal.aborted) setData({ portal, routeKey, activePage, historyPage });
    } catch {
      if (!controller.signal.aborted) setLoadFailed(true);
    }
  }, [activePage, historyPage, day, routeKey]);

  useEffect(() => {
    if (user && sectionOpen) void load();
    return () => request.current?.abort();
  }, [user, sectionOpen, load, businessDay]);

  useEffect(() => {
    setOffline(!navigator.onLine);
    function disconnected() { setOffline(true); }
    function connected() { setOffline(false); if (user && sectionOpen) void load(); }
    window.addEventListener('offline', disconnected);
    window.addEventListener('online', connected);
    return () => { window.removeEventListener('offline', disconnected); window.removeEventListener('online', connected); };
  }, [load, sectionOpen, user]);

  useEffect(() => {
    if (tab !== 'route' || !data || !localeReady || initialTour.current) return;
    initialTour.current = true;
    if (new URLSearchParams(window.location.search).get('tour') === '1') {
      setTour(true);
      return;
    }
    try { setTour(!localStorage.getItem(tourStorage)); } catch { setTour(true); }
  }, [data, localeReady, tab]);

  const findCurrentLocation = useCallback((quiet = false) => {
    if (!quiet) setFeedback(undefined);
    if (!navigator.geolocation) {
      if (!quiet) setFeedback('locationError');
      return;
    }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(({ coords }) => {
      setOrigin({ latitude: coords.latitude, longitude: coords.longitude });
      setLocating(false);
    }, () => {
      setLocating(false);
      if (!quiet) setFeedback('locationError');
    }, { timeout: 8500, maximumAge: 60_000 });
  }, []);

  useEffect(() => {
    if (tab !== 'route' || !user || !navigator.permissions?.query) return;
    let active = true;
    void navigator.permissions.query({ name: 'geolocation' }).then(({ state }) => {
      if (active && state === 'granted') findCurrentLocation(true);
    }).catch(() => { /* The menu remains available if permission status cannot be read. */ });
    return () => { active = false; };
  }, [user, tab, findCurrentLocation]);

  const route = data?.routeKey === routeKey ? data.portal.route : undefined;
  const routes = useMemo(() => {
    const stops = route?.items ?? [];
    const allPoints = stops.flatMap((mission) => {
      const point = routablePoint(mission);
      return point ? [{ mission, id: mission.id, scheduledFor: mission.appointmentKind === 'DAY_ONLY' ? null : mission.scheduledFor, ...point }] : [];
    });
    const ordered = orderScheduledStops(allPoints, origin ?? allPoints[0]);
    return { ordered, missing: stops.filter((mission) => !routablePoint(mission)), readyCount: allPoints.length };
  }, [route, origin]);
  const tooMany = !!route && route.total > route.limit;
  const links = tooMany ? [] : buildGoogleMapsSegments(routes.ordered, origin);
  const pageData = data && (tab === 'tasks' && data.activePage === activePage ? data.portal.active : tab === 'history' && data.historyPage === historyPage ? data.portal.history : undefined);
  const shownDay = day === 'other' && otherDate ? new Date(otherDate + 'T12:00:00+03:00') : new Date(now + (day === 'tomorrow' ? 86_400_000 : 0));

  function openView(view: View) {
    if (view === tab) return;
    const hash = view === 'home' ? '' : '#' + view;
    window.history.pushState(null, '', window.location.pathname + window.location.search + hash);
    setTab(view);
    setFeedback(undefined);
    setDialog(undefined);
    window.scrollTo(0, 0);
  }

  function closeTour() {
    try { localStorage.setItem(tourStorage, 'seen'); } catch { /* private browser */ }
    setTour(false);
  }

  function changeLocale(value: Locale) {
    setLocale(value);
    try { localStorage.setItem(localeStorage, value); } catch { /* private browser */ }
  }
  async function run(action: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setFeedback(undefined);
    try { await action(); setFeedback('success'); await load(); }
    catch (error) { setFeedback(error instanceof ApiClientError && error.code === 'DELIVERY_INVALID_TRANSITION' ? 'stale' : 'error'); }
    finally { setBusy(false); }
  }
  function card(mission: Mission, order?: number, actionsAllowed = true) {
    return <MissionCard key={mission.id} {...{ mission, order, locale, busy, actionsAllowed, now }}
      action={(action) => setDialog({ action, mission })}
      accept={() => void run(() => confirmHandover(mission.id))} resume={() => void run(() => resumeDeferredDelivery(mission.id))}
      showProof={tab === 'history' ? async () => {
        try {
          const detail = await getDelivery(mission.id);
          const proof = detail.attempts.find((attempt) => attempt.hasProof);
          if (!proof) { setFeedback('noProof'); return; }
          const { url } = await getDeliveryProofUrl(proof.id);
          window.open(url, '_blank', 'noopener,noreferrer');
        } catch { setFeedback('error'); }
      } : undefined} />;
  }

  if (!user || !localeReady) return <main className={styles.shell} aria-busy="true"><p role="status">{t('loading')}</p></main>;
  return <main className={`${styles.shell} ${sectionOpen ? styles.withDock : styles.landingShell}`} dir={locale === 'en' ? 'ltr' : 'rtl'} lang={locale}>
    <header className={styles.top}>
      <button type="button" className={`${styles.brand} ${styles.brandButton}`} aria-label={t('home')}
        onClick={() => openView('home')}>
        <Image src="/brand/zadLogo.png" width={51} height={48} alt="" priority />
        <span>{t('title')}<small>{t('welcome')} <bdi>{user.name}</bdi></small></span>
      </button>
      <div className={styles.tools}>
        <DelegateLanguagePicker locale={locale} onChange={changeLocale} />
        {sectionOpen && <button className={styles.quiet} type="button" title={t('tour')} aria-label={t('tour')} onClick={() => { openView('route'); setTour(true); }}><CircleHelp size={17} aria-hidden="true" /></button>}
        <button type="button" className={styles.quiet} title={t('logout')} aria-label={t('logout')} disabled={busy} onClick={async () => {
          setBusy(true); const error = await finishLogout(logout, () => router.push('/login')); if (error) setFeedback('error'); setBusy(false);
        }}><LogOut size={17} aria-hidden="true" /><span>{t('logout')}</span></button>
      </div>
    </header>
    {offline && <p className={styles.feedback} role="status">{t('offline')}</p>}
    {feedback && <div className={styles.feedback} role="status">{t(feedback)}</div>}
    {sectionOpen && loadFailed && <div className={styles.feedback} role="alert">{t('error')} <button type="button" className={styles.quiet} onClick={() => void load()}>{t('retry')}</button></div>}

    {tab === 'home' && <section className={styles.landing} aria-label={t('title')}>
      <nav className={styles.landingMenu} aria-label={t('title')}>
        {tabs.map(({ key, icon: Icon }) => <button key={key} type="button" className={styles.landingTile} onClick={() => openView(key)}>
          <span className={styles.landingIcon}><Icon size={26} aria-hidden="true" /></span>
          <span>{t(key)}</span>
        </button>)}
      </nav>
      <a href="tel:+966534494683" className={styles.landingSupport}><Phone size={17} aria-hidden="true" />{t('zaadHelp')}</a>
    </section>}

    {tab === 'route' && <>
      <section className={styles.hero} aria-labelledby="routes-title">
        <div className={styles.heroTop}><div className={styles.routeIntro}><h1 id="routes-title">{t('route')}</h1><span className={styles.date}><CalendarDays size={16} aria-hidden="true" /><bdi>{formattedDate.format(shownDay)}</bdi></span></div>
          <div className={styles.day} id="delegate-days" role="group" aria-label={t('time')}>{(['today', 'tomorrow', 'other'] as const).map((value) => <button key={value} type="button" aria-pressed={day === value} onClick={() => { if (value === 'other' && !otherDate) setOtherDate(riyadhDate(new Date(now + 2 * 86_400_000))); setDay(value); }}>{t(value === 'other' ? 'otherDate' : value)}</button>)}</div>
        </div>
        {day === 'other' && <input className={styles.routeDate} aria-label={t('otherDate')} type="date" min={businessDay} value={otherDate} onChange={(event) => setOtherDate(event.target.value)} />}
        <div className={styles.metrics}>
          <div><span>{t('allStops')}</span><strong>{route ? fmt.format(route.total) : '—'}</strong></div>
          <div><span>{t('deliveryReady')}</span><strong>{route ? fmt.format(routes.readyCount) : '—'}</strong></div>
          <div><span>{t('needsFollowUp')}</span><strong>{route ? fmt.format(route.items.length - routes.readyCount) : '—'}</strong></div>
        </div>
      </section>
      <section className={styles.routePanel} aria-labelledby="stops-title">
        <div className={styles.routeControls}>
          <div className={`${styles.sectionTop} ${styles.routeHeading}`}>
            <h2 id="stops-title">{t('routeStops')}</h2>
            <div className={styles.routeOpen}>
              {links.length === 1 && <a className={styles.primary} data-tour-open-route href={links[0]} target="_blank" rel="noreferrer"><Route size={18} aria-hidden="true" />{t('openRoute')}</a>}
              {links.length > 1 && <details className={styles.menu}>
                <summary className={styles.primary} data-tour-open-route><Route size={18} aria-hidden="true" />{t('openRoute')}<ChevronDown size={16} aria-hidden="true" /></summary>
                <div className={styles.menuItems} data-menu-content>{links.map((href, index) => <a key={href} href={href} target="_blank" rel="noreferrer">{t('leg')} {fmt.format(index + 1)}</a>)}</div>
              </details>}
            </div>
          </div>
          {routes.ordered.length > 1 && <button type="button" className={styles.quiet} disabled={locating} onClick={() => findCurrentLocation()}>
            <LocateFixed size={17} aria-hidden="true" />{t(locating ? 'locating' : 'start')}{origin && <Check size={15} aria-hidden="true" />}
          </button>}
        </div>
        <div className={styles.routeBody}>
          <h3 className={styles.shipmentsTitle}>{t('shipments')}</h3>
          {tooMany && <p role="alert" className={styles.feedback}>{t('routeLimit')}</p>}
          {!route && !loadFailed && <p role="status" className={styles.empty}>{t('loading')}</p>}
          {route && !routes.ordered.length && !routes.missing.length && <p className={styles.empty}>{t('noRoute')}</p>}
          <div className={styles.cards}>{routes.ordered.map(({ mission }, index) => card(mission, index + 1))}</div>
          {!!routes.missing.length && <div className={styles.missing}>
            <h3><TriangleAlert size={17} aria-hidden="true" />{t('needsFollowUp')} <bdi>{fmt.format(routes.missing.length)}</bdi></h3>
            <div className={styles.cards}>{routes.missing.map((mission) => card(mission))}</div>
          </div>}
        </div>
      </section>
    </>}

    {(tab === 'tasks' || tab === 'history') && <section className={styles.listPanel} aria-labelledby="list-title">
      <div className={styles.sectionTop}><h1 id="list-title">{t(tab === 'tasks' ? 'active' : 'history')}</h1>{pageData && <strong className={styles.count}>{fmt.format(pageData.total)}</strong>}</div>
      {!pageData && !loadFailed && <p className={styles.empty} role="status">{t('loading')}</p>}
      {pageData?.items.length === 0 && <p className={styles.empty}>{t(tab === 'history' ? 'noHistory' : 'noTasks')}</p>}
      <div className={styles.cards}>{pageData?.items.map((mission) => card(mission, undefined, tab !== 'history'))}</div>
      {pageData && pageData.totalPages > 1 && <div className={styles.pager}>
        <button type="button" className={styles.quiet} disabled={pageData.page <= 1} onClick={() => (tab === 'tasks' ? setActivePage : setHistoryPage)(pageData.page - 1)}>{t('prev')}</button>
        <span>{t('page')} <bdi>{fmt.format(pageData.page)} / {fmt.format(pageData.totalPages)}</bdi></span>
        <button type="button" className={styles.quiet} disabled={pageData.page >= pageData.totalPages} onClick={() => (tab === 'tasks' ? setActivePage : setHistoryPage)(pageData.page + 1)}>{t('more')}</button>
      </div>}
    </section>}
    {sectionOpen && <nav className={`${styles.tabs} ${styles.tabDock}`} id="delegate-tabs" aria-label={t('title')}>
      {tabs.map(({ key, icon: Icon }) => <button key={key} type="button" aria-current={key === tab ? 'page' : undefined} onClick={() => openView(key)}>
        <Icon size={19} aria-hidden="true" /><span>{t(key)}</span>
      </button>)}
    </nav>}
    {dialog && <MissionDialog key={`${dialog.mission.id}:${dialog.action}`} {...dialog} locale={locale} close={() => setDialog(undefined)} done={async () => { setFeedback(dialog.action === 'fail' ? 'appointmentSaved' : 'success'); setDialog(undefined); await load(); }} />}
    {tour && <DelegateTour locale={locale} onLocaleChange={changeLocale} close={closeTour} />}
  </main>;
}

function MissionCard({ mission, locale, order, busy, actionsAllowed, now, action, accept, resume, showProof }: {
  mission: Mission; locale: Locale; order?: number; busy: boolean; actionsAllowed: boolean; now: number;
  action: (type: DialogAction) => void; accept: () => void; resume: () => void; showProof?: () => void;
}) {
  const t = translate(locale);
  const { beneficiary, status } = mission;
  const point = pointFor(mission);
  const number = saudiWhatsAppNumber(beneficiary.phone);
  const hasCustody = status === 'OUT_WITH_DELEGATE' || status === 'DELIVERY_FAILED' || status === 'DEFERRED';
  const contact = hasCustody && actionsAllowed;
  const needsFollowUp = (status === 'OUT_WITH_DELEGATE' || status === 'DEFERRED') && (!point || !number);
  const scheduled = mission.scheduledFor ? new Date(mission.scheduledFor) : null;
  const exact = !mission.appointmentKind || mission.appointmentKind === 'EXACT';
  const dateLabel = scheduled && new Intl.DateTimeFormat(locales[locale], {
    dateStyle: 'short', ...(exact ? { timeStyle: 'short', hour12: locale === 'ar' } : {}), timeZone: 'Asia/Riyadh',
  }).format(scheduled);
  const period = mission.appointmentKind === 'MORNING' ? t('morning') : mission.appointmentKind === 'EVENING' ? t('evening') : '';
  const time = dateLabel ? [dateLabel, period || (exact ? '' : t('flexibleTime'))].filter(Boolean).join(' · ') : t('flexibleTime');
  const fmt = new Intl.NumberFormat(locales[locale], { maximumFractionDigits: 1 });
  const actions: CardAction[] = [];
  if (actionsAllowed && status === 'PENDING_DELEGATE_ACKNOWLEDGEMENT') actions.push('accept', 'decline');
  if (actionsAllowed && (status === 'OUT_WITH_DELEGATE' || status === 'DEFERRED')) actions.push('deliver');
  if (contact) actions.push('reschedule');
  if (actionsAllowed && (status === 'OUT_WITH_DELEGATE' || status === 'DEFERRED')) actions.push('fail');
  if (contact) actions.push('updatePin');
  if (actionsAllowed && status === 'DEFERRED') actions.push('resume');
  if (actionsAllowed && (status === 'DELIVERY_FAILED' || status === 'DEFERRED')) actions.push('return');

  const pinLink = point && mapsPin(point);
  const today = riyadhDate(new Date(now));
  const visitToday = status !== 'DELIVERY_FAILED' && (!scheduled || riyadhDate(scheduled) <= today);
  const pinReply = 'يرجى الرد بـ «الموقع صحيح» أو إرسال رابط الموقع الصحيح.';
  const whatsAppDrafts = [
    ...(pinLink && visitToday ? [{ label: 'comingToday' as const, explanation: 'tourComing' as const, body: ['السلام عليكم، معكم مندوب جمعية الزاد.', 'سأصل اليوم لتسليم أجهزتكم في الموقع التالي', pinLink, pinReply].join('\n') }] : []),
    ...(pinLink ? [{ label: 'confirmPin' as const, explanation: 'tourConfirmPin' as const, body: ['السلام عليكم، معكم مندوب جمعية الزاد.', 'هل هذا هو موقع تسليم أجهزتكم؟', pinLink, pinReply].join('\n') }] : []),
    { label: 'template' as const, explanation: 'tourTemplate' as const, body: 'السلام عليكم، معكم مندوب جمعية الزاد لتنسيق تسليم أجهزتكم.\nيرجى الرد باليوم والوقت المناسبين لكم.' },
    { label: 'followUp' as const, explanation: 'tourFollowUp' as const, body: 'السلام عليكم، معكم مندوب جمعية الزاد. حاولت التواصل معكم لتسليم أجهزتكم.\nيرجى الرد باليوم والوقت المناسبين أو الاتصال بي للتنسيق.' },
  ];
  const supportPhone = mission.supportContact?.phone.replace(/[^\d+]/g, '');

  return <article className={styles.card} aria-label={order === 1 ? t('nextStop') : undefined}>
    {order === 1 && <div className={styles.nextStop}>{t('nextStop')}</div>}
    <div className={styles.cardTop}>
      <div className={styles.cardIdentity}>
        {order && <span className={styles.order} aria-hidden="true">{fmt.format(order)}</span>}
        <div className={styles.cardName}><h3><bdi>{beneficiary.name}</bdi></h3></div>
      </div>
      <div className={styles.cardMeta}>
        <p className={styles.cardPlace}><MapPin size={15} aria-hidden="true" /><bdi>{[beneficiary.district, beneficiary.city].filter(Boolean).join(' · ')}</bdi></p>
        <span className={styles.badge} data-tone={status === 'DELIVERY_FAILED' || needsFollowUp ? 'attention' : status === 'DELIVERY_CLOSED' || status === 'DELIVERED' ? 'good' : 'normal'}>{needsFollowUp ? t('needsFollowUp') : statusLabel(locale, status)}</span>
      </div>
    </div>
    <div className={styles.facts}>
      <span className={styles.appointmentFact}><Clock3 size={16} aria-hidden="true" /><bdi>{time}</bdi></span>
      <span title={t('basket')}><Package size={16} aria-hidden="true" />{beneficiary.needs.length ? fmt.format(beneficiary.needs.length) : '—'}</span>
    </div>
    {actionsAllowed && <div className={styles.cardControls}>
      {contact && <div className={styles.quickActions}>
        {point && number && <a className={styles.primary} href={mapsDirections(point, [], undefined, true)} target="_blank" rel="noreferrer"><Navigation size={17} aria-hidden="true" />{t('navigation')}</a>}
        {number && <a className={styles.quiet} href={'tel:+' + number}><Phone size={16} aria-hidden="true" />{t('call')}</a>}
        {number && <details className={styles.menu}>
          <summary className={styles.whatsappButton} data-tour-whatsapp><Image src="/brand/whatsapp.svg" alt="" width={17} height={17} unoptimized /><span>{t('whatsapp')}</span><ChevronDown size={14} aria-hidden="true" /></summary>
          <div className={styles.menuItems} data-menu-content>{whatsAppDrafts.map(({ label, explanation, body }) => <a key={label} href={'https://wa.me/' + number + '?text=' + encodeURIComponent(body)} target="_blank" rel="noreferrer" onClick={(event) => { const menu = event.currentTarget.closest('details'); if (menu) menu.open = false; }}><span>{t(label)}</span><small className={styles.menuExplanation}>{t(explanation)}</small></a>)}</div>
        </details>}
      </div>}
      {!!actions.length && <details className={styles.menu}>
        <summary className={styles.statusSelect} data-tour-actions>{t('statusActions')}<ChevronDown size={16} aria-hidden="true" /></summary>
        <div className={styles.menuItems} data-menu-content>{actions.map((item) => {
          const explanation = actionExplanations[item];
          return <button key={item} type="button" disabled={busy} onClick={(event) => {
            const menu = event.currentTarget.closest('details');
            if (menu) menu.open = false;
            if (item === 'accept') accept();
            else if (item === 'resume') resume();
            else action(item);
          }}><span>{t(item)}</span>{explanation && <small className={styles.menuExplanation}>{t(explanation)}</small>}</button>;
        })}</div>
      </details>}
      {contact && (!point || !number) && <span className={styles.photoName}>{t(!point && !number ? 'addressAndPhoneMissing' : !number ? 'phoneMissingHint' : 'missing')}</span>}
    </div>}
    <details className={styles.details} data-tour-support={actionsAllowed && supportPhone ? true : undefined}><summary>{t('details')} <ChevronDown size={17} aria-hidden="true" /></summary>
      <dl><div><dt>{t('basket')}</dt><dd>{beneficiary.needs.map((need) => deviceLabel(locale, need.deviceType)).join(locale === 'en' ? ', ' : '، ') || t('noBasket')}</dd></div>{mission.association?.name && <div><dt>{t('association')}</dt><dd><bdi>{mission.association.name}</bdi></dd></div>}</dl>
      {actionsAllowed && supportPhone && <div className={styles.detailSupport}>
        <a className={styles.quiet} href={'tel:' + supportPhone}><Phone size={16} aria-hidden="true" />{t('callSupport')}</a>
        <small>{t(mission.supportContact?.source === 'association' ? 'supportAssociation' : 'supportAdmin')}</small>
      </div>}
      {showProof && <button className={styles.quiet} type="button" onClick={showProof}>{t('showProof')}</button>}
    </details>
  </article>;
}
