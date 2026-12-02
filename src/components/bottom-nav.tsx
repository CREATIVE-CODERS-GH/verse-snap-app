import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { useState } from "react";
import { getLastRead } from "@/lib/last-read";
import { BookmarkIcon, BookOpenIcon, HomeIcon, PersonIcon } from "@/components/stitch-icons";

// Tab bar: four tabs (Home, Bible, Saved, Profile), 10px labels, muted when idle, near-black (soft white
// in dark mode) and semibold when active. History lives inside Profile, so it no longer has its own tab.
const TAB_CLASS =
  "flex min-h-12 w-full flex-col items-center justify-center gap-1 text-nav-inactive transition-colors hover:text-nav-active focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-[status=active]:text-nav-active [&[data-status=active]>span]:font-semibold";
const LABEL_CLASS = "text-[10px] font-medium leading-none tracking-tight";
const ICON_CLASS = "h-5 w-5";

function BibleTab() {
  const navigate = useNavigate();
  const [lastRead] = useState(() => getLastRead());
  // The reader, single verse page, book index and reflection journal all count as "Bible".
  const active = useRouterState({
    select: (state) => /^\/(chapter|verse|books|reflect)(\/|$)/.test(state.location.pathname),
  });

  return (
    <button
      type="button"
      data-status={active ? "active" : undefined}
      aria-current={active ? "page" : undefined}
      className={TAB_CLASS}
      onClick={() =>
        navigate({
          to: "/chapter/$translation/$book/$chapter",
          params: {
            translation: lastRead.translation,
            book: lastRead.bookId,
            chapter: String(lastRead.chapter),
          },
        })
      }
    >
      <BookOpenIcon className={ICON_CLASS} />
      <span className={LABEL_CLASS}>Bible</span>
    </button>
  );
}

function ProfileTab() {
  // Profile (the /settings screen) and everything opened from it, including History, count as "Profile".
  const active = useRouterState({
    select: (state) => /^\/(settings|history)(\/|$)/.test(state.location.pathname),
  });

  return (
    <Link
      to="/settings"
      data-status={active ? "active" : undefined}
      aria-current={active ? "page" : undefined}
      className={TAB_CLASS}
    >
      <PersonIcon className={ICON_CLASS} />
      <span className={LABEL_CLASS}>Profile</span>
    </Link>
  );
}

export function BottomNav() {
  return (
    <nav className="fixed inset-x-0 bottom-0 z-20 border-t border-nav-border bg-nav-bg/95 font-stitch backdrop-blur-md">
      <ul className="mx-auto grid max-w-[30rem] grid-cols-4 px-4 pt-0.5 pb-[max(0.125rem,env(safe-area-inset-bottom))]">
        <li>
          <Link to="/" activeOptions={{ exact: true }} className={TAB_CLASS}>
            {({ isActive }) => (
              <>
                <HomeIcon filled={isActive} className={ICON_CLASS} />
                <span className={LABEL_CLASS}>Home</span>
              </>
            )}
          </Link>
        </li>
        <li>
          <BibleTab />
        </li>
        <li>
          <Link to="/saved" activeOptions={{ exact: false }} className={TAB_CLASS}>
            {({ isActive }) => (
              <>
                <BookmarkIcon filled={isActive} className={ICON_CLASS} />
                <span className={LABEL_CLASS}>Saved</span>
              </>
            )}
          </Link>
        </li>
        <li>
          <ProfileTab />
        </li>
      </ul>
    </nav>
  );
}
