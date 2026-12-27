import {ReadingPlace} from '../Continuity';
import { Soundtrack } from "../components/NoteSoundtrack";
import { useState, useEffect, useRef, type FormEvent } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import DOMPurify from 'dompurify';
import { marked } from 'marked';

const API = '/api';

interface Chapter {
  id: number;
  title: string;
  live: boolean;
  free: boolean;
}

export default function NoteRead() {
  const { collectionId, noteId } = useParams<{ collectionId: string; noteId: string }>();
  const { user, signedIn, loading: authLoading } = useAuth();
  const navigate = useNavigate();
  const [note, setNote] = useState<any>(null);
  useEffect(()=>{
    if(!note?.live||String(note.id)!==noteId)return;
    const mark=(event:string)=>void fetch('/api/reading-signal',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({note:noteId,event})}).catch(()=>{});
    mark('start');
    const end=document.querySelector('[data-reading-end]');
    if(!end)return;
    const observer=new IntersectionObserver(entries=>{if(entries[0].isIntersecting){mark('end');observer.disconnect()}});
    observer.observe(end);return ()=>observer.disconnect()
  },[note?.live,note?.id,noteId]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [viewCount, setViewCount] = useState(0);
  const [noteLiked, setNoteLiked] = useState(false);
  const [noteLikeCount, setNoteLikeCount] = useState(0);
  const [story, setStory] = useState<any>(null);
  const [chapters, setChapters] = useState<Chapter[]>([]);
  const [currentIndex, setCurrentIndex] = useState(-1);
  const [showChapterDropdown, setShowChapterDropdown] = useState(false);
  const chapterDropdownRef = useRef<HTMLDivElement>(null);
  const chapterDropdownBottomRef = useRef<HTMLDivElement>(null);
  const [dropdownPosition, setDropdownPosition] = useState<'center' | 'right'>('center');
  const [fontScale, setFontScale] = useState<1 | 1.5 | 2>(() => {
    const saved = localStorage.getItem('fiction-hall-reading-scale');
    return saved === '1.5' ? 1.5 : saved === '2' ? 2 : 1;
  });
  const noteBodyRef = useRef<HTMLDivElement>(null);
  const selectedRangeRef = useRef<Range | null>(null);
  const [selectedExcerpt, setSelectedExcerpt] = useState('');
  const [selectionPoint, setSelectionPoint] = useState<{ left: number; top: number } | null>(null);
  const [bookmarkOpen, setBookmarkOpen] = useState(false);
  const [bookmarkReflection, setBookmarkReflection] = useState('');
  const [bookmarkSaving, setBookmarkSaving] = useState(false);
  const [bookmarkMessage, setBookmarkMessage] = useState('');
  const [bookmarkError, setBookmarkError] = useState('');
  const excerptTooLong = Array.from(selectedExcerpt).length > 280;

  useEffect(() => {
    const clearSelectionAction = () => {
      selectedRangeRef.current = null;
      setSelectedExcerpt('');
      setSelectionPoint(null);
    };
    const positionSelectionAction = (range: Range) => {
      const rect = range.getBoundingClientRect();
      if (!rect.width && !rect.height) return;
      const actionWidth = Math.min(260, Math.max(120, window.innerWidth - 24));
      const maxLeft = Math.max(12, window.innerWidth - actionWidth - 12);
      const left = Math.max(12, Math.min(maxLeft, rect.left + rect.width / 2 - actionWidth / 2));
      const below = rect.bottom + 8;
      const top = below + 44 < window.innerHeight ? below : Math.max(12, rect.top - 48);
      setSelectionPoint({ left, top });
    };
    const captureSelection = () => {
      if (bookmarkOpen) return;
      const selection = window.getSelection();
      const body = noteBodyRef.current;
      if (!selection || !body || !selection.rangeCount || selection.isCollapsed) {
        // Browsers can collapse a selection immediately after reporting it.
        // The excerpt/range already captured in React state remains actionable.
        return;
      }
      if (!body.contains(selection.anchorNode) || !body.contains(selection.focusNode)) {
        clearSelectionAction();
        return;
      }
      const range = selection.getRangeAt(0).cloneRange();
      const excerpt = range.toString().replace(/\s+/gu, ' ').trim();
      if (!excerpt) return;
      selectedRangeRef.current = range;
      setSelectedExcerpt(excerpt);
      positionSelectionAction(selectedRangeRef.current);
    };
    const repositionSelectionAction = () => {
      if (selectedRangeRef.current) positionSelectionAction(selectedRangeRef.current);
    };
    const dismissOnPointerDown = (event: PointerEvent) => {
      if (bookmarkOpen || !selectedRangeRef.current) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (noteBodyRef.current?.contains(target) || target.closest('.bookmark-selection-action')) return;
      clearSelectionAction();
    };
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !bookmarkOpen) clearSelectionAction();
    };
    document.addEventListener('mouseup', captureSelection);
    document.addEventListener('keyup', captureSelection);
    let touchCaptureTimer: number | undefined;
    const captureTouchSelection = () => {
      window.clearTimeout(touchCaptureTimer);
      touchCaptureTimer = window.setTimeout(captureSelection, 50);
    };
    document.addEventListener('touchend', captureTouchSelection);
    document.addEventListener('pointerdown', dismissOnPointerDown);
    document.addEventListener('keydown', dismissOnEscape);
    window.addEventListener('scroll', repositionSelectionAction, true);
    if (!bookmarkOpen && selectedRangeRef.current) repositionSelectionAction();
    return () => {
      document.removeEventListener('mouseup', captureSelection);
      document.removeEventListener('keyup', captureSelection);
      document.removeEventListener('touchend', captureTouchSelection);
      window.clearTimeout(touchCaptureTimer);
      document.removeEventListener('pointerdown', dismissOnPointerDown);
      document.removeEventListener('keydown', dismissOnEscape);
      window.removeEventListener('scroll', repositionSelectionAction, true);
    };
  }, [bookmarkOpen]);

  useEffect(() => {
    if (!bookmarkOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setBookmarkOpen(false);
    };
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [bookmarkOpen]);

  useEffect(() => {
    localStorage.setItem('fiction-hall-reading-scale', String(fontScale));
  }, [fontScale]);
  useEffect(() => {
    const body = noteBodyRef.current;
    if (!body || authLoading || loading) return;
    const objectUrls: string[] = [];
    let active = true;
    const hydrateImages = async () => {
      const images = Array.from(body.querySelectorAll<HTMLImageElement>('img[data-protected-image-src]'));
      await Promise.all(images.map(async image => {
        const url = image.dataset.protectedImageSrc;
        if (!url) return;
        try {
          const response = await fetch(url, { headers: signedIn ? { } : {} });
          if (!response.ok) { image.alt = 'Image unavailable'; return; }
          const objectUrl = URL.createObjectURL(await response.blob());
          if (!active) { URL.revokeObjectURL(objectUrl); return; }
          objectUrls.push(objectUrl);
          image.src = objectUrl;
          image.loading = 'eager';
          image.decoding = 'async';
        } catch { image.alt = 'Image unavailable'; }
      }));
    };
    hydrateImages();
    return () => {
      active = false;
      objectUrls.forEach(URL.revokeObjectURL);
    };
  }, [note?.text, noteId, signedIn, authLoading, loading]);

  useEffect(() => {
    if (authLoading) return;
    const load = async () => {
      selectedRangeRef.current = null;
      setSelectedExcerpt('');
      setSelectionPoint(null);
      setBookmarkOpen(false);
      setBookmarkMessage('');
      setBookmarkError('');
      try {
        // Load story info for author check
        const storyRes = await fetch(`${API}/collections/${collectionId}`);
        if (storyRes.ok) {
          const storyData = await storyRes.json();
          setStory(storyData);
        }

        const headers: Record<string, string> = {};

        const res = await fetch(`${API}/notes/${noteId}`, { headers });
        if (!res.ok) {
          const data = await res.json();
          if (res.status === 403) setError('locked');
          else setError(data.error || 'Not found');
          setLoading(false);
          return;
        }
        const data = await res.json();
        setNote(data);
        setViewCount(data.viewCount || 0);
        setNoteLikeCount(data.noteLikeCount || 0);

        // Load all chapters in this collection for navigation
        const allChaptersRes = await fetch(`${API}/collections/${collectionId}/notes?pageSize=1000`, { headers });
        if (allChaptersRes.ok) {
          const allChaptersData = await allChaptersRes.json();
          const allChapters: Chapter[] = (allChaptersData.notes || []).map((n: any) => ({
            id: n.id,
            title: n.title,
            live: n.live,
            free: n.free,
          }));
          setChapters(allChapters);
          const idx = allChapters.findIndex(c => c.id === parseInt(noteId!));
          setCurrentIndex(idx);
        }

        // Load like status for note
        if (signedIn) {
          const noteLikeRes = await fetch(`${API}/notes/${noteId}/emotion/status`, { headers: { } });
          if (noteLikeRes.ok) { const d = await noteLikeRes.json(); setNoteLiked(d.liked); }
        }

        // Only live chapters have reader views and belong in last-read history.
        if (signedIn && data.live) {
          await fetch(`${API}/notes/${noteId}/view`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
          });
          await fetch(`${API}/fiction/last-view`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ noteId }),
          });
        }
      } catch (e: any) { setError(e.message); }
      setLoading(false);
    };
    load();
  }, [noteId, signedIn, collectionId, authLoading]);

  const toggleNoteLike = async () => {
    if (!signedIn) { navigate('/auth'); return; }
    const res = await fetch(`${API}/notes/${noteId}/emotion`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ emotion: noteLiked ? 'indifferent' : 'like' }),
    });
    if (res.ok) { setNoteLiked(!noteLiked); const d = await res.json(); setNoteLikeCount(d.likeCount); }
  };

  const openBookmarkComposer = () => {
    setBookmarkMessage('');
    setBookmarkError('');
    if (!signedIn) { navigate('/auth'); return; }
    if (!selectedExcerpt) {
      setBookmarkMessage('Select a passage in the chapter first.');
      return;
    }
    if (excerptTooLong) {
      setBookmarkError('Choose a shorter passage—up to 280 characters.');
      return;
    }
    setBookmarkOpen(true);
    setSelectionPoint(null);
  };

  const submitBookmark = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!signedIn || !selectedExcerpt || !bookmarkReflection.trim() || bookmarkSaving) return;
    setBookmarkSaving(true);
    setBookmarkError('');
    try {
      const res = await fetch(`${API}/bookmarks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ writingId: Number(noteId), excerpt: selectedExcerpt, reflection: bookmarkReflection }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || 'This moment could not be saved.');
      setBookmarkOpen(false);
      setBookmarkReflection('');
      setSelectedExcerpt('');
      selectedRangeRef.current = null;
      setBookmarkMessage('Shared on /bookmark. Your name will not appear there.');
      window.getSelection()?.removeAllRanges();
    } catch (e: unknown) {
      setBookmarkError(e instanceof Error ? e.message : 'This moment could not be saved.');
    } finally {
      setBookmarkSaving(false);
    }
  };

  const goToPrevChapter = () => {
    if (currentIndex > 0) {
      const prevChapter = chapters[currentIndex - 1];
      navigate(`/fiction/collections/${collectionId}/notes/${prevChapter.id}`);
    }
  };

  const goToNextChapter = () => {
    if (currentIndex >= 0 && currentIndex < chapters.length - 1) {
      const nextChapter = chapters[currentIndex + 1];
      navigate(`/fiction/collections/${collectionId}/notes/${nextChapter.id}`);
    }
  };

  const toggleChapterDropdown = (wrapperEl: HTMLDivElement | null) => {
    if (showChapterDropdown) {
      setShowChapterDropdown(false);
      return;
    }
    if (wrapperEl) {
      const rect = wrapperEl.getBoundingClientRect();
      const dropdownRight = rect.left + 140;
      setDropdownPosition(dropdownRight > window.innerWidth - 16 ? 'right' : 'center');
    }
    setShowChapterDropdown(true);
  };

  const goToChapter = (chapterId: number) => {
    setShowChapterDropdown(false);
    navigate(`/fiction/collections/${collectionId}/notes/${chapterId}`);
  };

  if (loading) return <div className="loading">Loading...</div>;

  if (error === 'locked') {
    return (
      <div className="card lock-screen">
        <h2>🔒 Premium Content</h2>
        <p>This chapter is part of a premium collection. Head to the <Link to={`/fiction/collections/${collectionId}/notes`}>collection page</Link> to unlock all chapters.</p>
      </div>
    );
  }

  if (error) return <div className="error-msg">{error}</div>;
  if (!note) return <div className="error-msg">Note not found</div>;

  const htmlContent = marked(note.text || '') as string;
  const fixedHtml = htmlContent.replace(
    /https:\/\/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)(?:\/[^\s"<>]*)?/g,
    'https://lh3.googleusercontent.com/d/$1'
  ).replace(/<img\b([^>]*)>/gi, (tag, attributes: string) => {
    const source = attributes.match(/\bsrc=(['"])(\/api\/images\/[^'"]+)\1/i);
    if (!source) return tag;
    const placeholder = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=';
    return tag.replace(source[0], `src="${placeholder}" data-protected-image-src="${source[2]}"`);
  });

  const isAuthor = user && story && user.id === story.user_id;

  const prevChapter = currentIndex > 0 ? chapters[currentIndex - 1] : null;
  const nextChapter = currentIndex >= 0 && currentIndex < chapters.length - 1 ? chapters[currentIndex + 1] : null;

  return (
    <div className="note-read-page">
      <div className="breadcrumb">
        <Link to="/fiction">← Fiction</Link>
        <span> / </span>
        <Link to={`/fiction/collections/${collectionId}/notes`}>{note.story_title}</Link>
      </div>

      {/* Chapter Navigation Bar */}
      {chapters.length > 1 && (
        <div className="chapter-nav-bar">
          <button
            className="btn btn-outline btn-sm"
            disabled={!prevChapter}
            onClick={goToPrevChapter}
          >
            ← {prevChapter ? prevChapter.title : 'Previous'}
          </button>

          <div className="chapter-dropdown-wrapper" ref={chapterDropdownRef}>
            <button
              className="btn btn-primary btn-sm"
              onClick={() => toggleChapterDropdown(chapterDropdownRef.current)}
            >
              📖 Chapter {currentIndex + 1} of {chapters.length} ▼
            </button>
            {showChapterDropdown && (
              <div className="chapter-dropdown" style={dropdownPosition === 'right' ? { left: 'auto', right: 0, transform: 'none' } : {}}>
                {chapters.map((ch, idx) => (
                  <div
                    key={ch.id}
                    className={`chapter-dropdown-item ${idx === currentIndex ? 'current' : ''}`}
                    onClick={() => goToChapter(ch.id)}
                  >
                    <span className="chapter-num">{idx + 1}.</span>
                    <span className="chapter-title">{ch.title}</span>
                    {!ch.free && <span className="chapter-lock">🔒</span>}
                    {idx === currentIndex && <span className="chapter-current-mark">◄</span>}
                  </div>
                ))}
              </div>
            )}
          </div>

          <button
            className="btn btn-outline btn-sm"
            disabled={!nextChapter}
            onClick={goToNextChapter}
          >
            {nextChapter ? nextChapter.title : 'Next'} →
          </button>
        </div>
      )}

      <Soundtrack />
      <article className="note-content card">
        <header className="note-header">
          <h1>{note.title}</h1>
          {user&&note.live&&String(note.id)===noteId&&<ReadingPlace key={noteId} user={user.username} title={note.title}/>}
          <div className="note-meta">
            <span>by <Link to={`/author/${encodeURIComponent(note.author_display)}`}>{note.author_display}</Link></span>
            <span>{note.word_count} words</span>
            <span>👁 {viewCount} views</span>
          </div>
          <div className="note-actions">
            <button className={`btn ${noteLiked ? 'btn-danger' : 'btn-outline'}`} onClick={toggleNoteLike}>
              💖 {noteLikeCount}
            </button>
            {note.live && (
              <button className="btn btn-outline" onClick={openBookmarkComposer}>
                {signedIn ? '“ Save moment' : 'Sign in to save a moment'}
              </button>
            )}
            {isAuthor && !note.live && (
              <button className="btn btn-outline" onClick={() => navigate(`/fiction/collections/${collectionId}/notes/${noteId}/write`)}>
                ✏️ Edit
              </button>
            )}
          </div>
          <div className="reading-controls" aria-label="Reading text size">
            <span>Text size</span>
            {([1, 1.5, 2] as const).map(scale => (
              <button key={scale} className={`reading-scale-btn ${fontScale === scale ? 'active' : ''}`} onClick={() => setFontScale(scale)} aria-pressed={fontScale === scale}>
                {scale === 1 ? 'A' : scale === 1.5 ? 'A+' : 'A++'}
              </button>
            ))}
            <small>{fontScale === 1 ? 'Standard' : fontScale === 1.5 ? 'Large' : 'Extra large'}</small>
          </div>
          {note.labels?.length > 0 && (
            <div className="item-labels">
              {note.labels.map((l: any) => <span key={l.name} className="badge badge-label">{l.name}</span>)}
            </div>
          )}
          {bookmarkMessage && <p className="bookmark-reader-message" role="status">{bookmarkMessage}</p>}
          {bookmarkError && !bookmarkOpen && <p className="error-msg" role="alert">{bookmarkError}</p>}
        </header>
        <div ref={noteBodyRef} className="note-body markdown-body" style={{ fontSize: `${1.125 * fontScale}rem` }} dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(fixedHtml) }} />
      <div data-reading-end style={{height:1}}/></article>

      {note.live && selectionPoint && selectedExcerpt && (
        <button
          type="button"
          className="bookmark-selection-action"
          style={{ left: selectionPoint.left, top: selectionPoint.top }}
          disabled={excerptTooLong}
          aria-label={excerptTooLong ? 'Select a shorter passage to save a moment' : signedIn ? 'Save selected passage as a public bookmark' : 'Sign in to save this passage'}
          onMouseDown={event => event.preventDefault()}
          onClick={openBookmarkComposer}
        >
          {excerptTooLong ? 'Shorten passage' : signedIn ? 'Save moment' : 'Sign in to save'}
        </button>
      )}

      {bookmarkOpen && (
        <div className="bookmark-compose-backdrop">
          <form className="bookmark-compose card" role="dialog" aria-modal="true" aria-labelledby="bookmark-compose-title" onSubmit={submitBookmark}>
            <p className="eyebrow">A MOMENT WORTH KEEPING</p>
            <h2 id="bookmark-compose-title">What did this passage bring up for you?</h2>
            <blockquote className="bookmark-compose-excerpt">“{selectedExcerpt}”</blockquote>
            <label className="bookmark-reflection-label" htmlFor="bookmark-reflection">Your feeling <span>Required</span></label>
            <textarea
              id="bookmark-reflection"
              className="input bookmark-reflection-input"
              value={bookmarkReflection}
              onChange={event => setBookmarkReflection(event.target.value)}
              placeholder="This reminded me of…"
              maxLength={600}
              rows={4}
              required
              autoFocus
            />
            <div className="bookmark-public-notice">
              <strong>Public on /bookmark</strong>
              <span>Your passage and feeling will be visible to everyone. Your name and profile will not be shown.</span>
            </div>
            {bookmarkError && <p className="error-msg" role="alert">{bookmarkError}</p>}
            <div className="bookmark-compose-actions">
              <button type="button" className="btn btn-outline" onClick={() => setBookmarkOpen(false)} disabled={bookmarkSaving}>Cancel</button>
              <button type="submit" className="btn btn-primary" disabled={bookmarkSaving || !bookmarkReflection.trim()}>
                {bookmarkSaving ? 'Sharing…' : 'Share moment'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Bottom Chapter Navigation */}
      {chapters.length > 1 && (
        <div className="chapter-nav-bottom">
          <button
            className="btn btn-outline"
            disabled={!prevChapter}
            onClick={goToPrevChapter}
          >
            ← {prevChapter ? `Prev: ${prevChapter.title}` : 'No Previous Chapter'}
          </button>

          <div className="chapter-dropdown-wrapper" ref={chapterDropdownBottomRef}>
            <button
              className="btn btn-primary btn-sm"
              onClick={() => toggleChapterDropdown(chapterDropdownBottomRef.current)}
            >
              📖 All Chapters ({chapters.length}) ▼
            </button>
            {showChapterDropdown && (
              <div className="chapter-dropdown" style={dropdownPosition === 'right' ? { left: 'auto', right: 0, transform: 'none' } : {}}>
                {chapters.map((ch, idx) => (
                  <div
                    key={ch.id}
                    className={`chapter-dropdown-item ${idx === currentIndex ? 'current' : ''}`}
                    onClick={() => goToChapter(ch.id)}
                  >
                    <span className="chapter-num">{idx + 1}.</span>
                    <span className="chapter-title">{ch.title}</span>
                    {!ch.free && <span className="chapter-lock">🔒</span>}
                    {idx === currentIndex && <span className="chapter-current-mark">◄</span>}
                  </div>
                ))}
              </div>
            )}
          </div>

          <button
            className="btn btn-outline"
            disabled={!nextChapter}
            onClick={goToNextChapter}
          >
            {nextChapter ? `Next: ${nextChapter.title}` : 'No Next Chapter'} →
          </button>
        </div>
      )}
    </div>
  );
}
