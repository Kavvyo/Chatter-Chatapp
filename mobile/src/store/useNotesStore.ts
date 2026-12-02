import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';

const NOTES_STORAGE_KEY = 'chatter_local_notes_v1';
const NOTES_PREFS_KEY = 'chatter_local_notes_prefs_v1';

export type NoteColorKey =
  | 'default'
  | 'coral'
  | 'peach'
  | 'sand'
  | 'mint'
  | 'sage'
  | 'fog'
  | 'storm'
  | 'dusk'
  | 'blossom';

export interface NotePaletteOption {
  key: NoteColorKey;
  label: string;
  bg: string;
  border: string;
}

export const KEEP_NOTE_COLORS: NotePaletteOption[] = [
  { key: 'default', label: 'Default', bg: '#ffffff', border: '#e0e3e7' },
  { key: 'coral', label: 'Coral', bg: '#faafa8', border: '#f29b93' },
  { key: 'peach', label: 'Peach', bg: '#f39f76', border: '#ea8f63' },
  { key: 'sand', label: 'Sand', bg: '#fff8b8', border: '#efe599' },
  { key: 'mint', label: 'Mint', bg: '#e2f6d3', border: '#cbe8b6' },
  { key: 'sage', label: 'Sage', bg: '#b4ddd3', border: '#9dcfC2' },
  { key: 'fog', label: 'Fog', bg: '#d4e4ed', border: '#bccfda' },
  { key: 'storm', label: 'Storm', bg: '#aeccdc', border: '#97b9cb' },
  { key: 'dusk', label: 'Dusk', bg: '#d3bfdb', border: '#bfa6c9' },
  { key: 'blossom', label: 'Blossom', bg: '#f6e2dd', border: '#e7cbc4' },
];

export function getNoteColorStyle(key?: NoteColorKey): NotePaletteOption {
  return KEEP_NOTE_COLORS.find((c) => c.key === key) || KEEP_NOTE_COLORS[0];
}

export interface LocalNote {
  id: string;
  title: string;
  content: string;
  color: NoteColorKey;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
}

interface NotesStoragePayload {
  initialized: boolean;
  notes: LocalNote[];
}

interface NotesState {
  notes: LocalNote[];
  isLoaded: boolean;
  viewMode: 'grid' | 'list';

  loadNotes: () => Promise<void>;
  addNote: (data: {
    title: string;
    content: string;
    color?: NoteColorKey;
    pinned?: boolean;
  }) => Promise<LocalNote | null>;
  updateNote: (
    id: string,
    patch: Partial<Pick<LocalNote, 'title' | 'content' | 'color' | 'pinned'>>
  ) => Promise<void>;
  deleteNote: (id: string) => Promise<void>;
  togglePin: (id: string) => Promise<void>;
  toggleViewMode: () => Promise<void>;
}

function createInitialNotes(): LocalNote[] {
  const now = Date.now();
  return [
    {
      id: `note_${now}_1`,
      title: 'Welcome to Notes',
      content: 'Capture ideas, reminders, and quick checklists locally on your device.',
      color: 'sand',
      pinned: true,
      createdAt: now - 3600_000,
      updatedAt: now - 3600_000,
    },
    {
      id: `note_${now}_2`,
      title: 'Tips',
      content: 'Tap + to add a new note.\nLong-press any note card to pin or delete it.',
      color: 'mint',
      pinned: false,
      createdAt: now - 7200_000,
      updatedAt: now - 7200_000,
    },
  ];
}

async function persistNotesList(notes: LocalNote[]) {
  try {
    const payload: NotesStoragePayload = { initialized: true, notes };
    await AsyncStorage.setItem(NOTES_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore local storage errors gracefully
  }
}

export const useNotesStore = create<NotesState>((set, get) => ({
  notes: [],
  isLoaded: false,
  viewMode: 'grid',

  loadNotes: async () => {
    if (get().isLoaded) return;
    try {
      const [rawNotes, rawPrefs] = await Promise.all([
        AsyncStorage.getItem(NOTES_STORAGE_KEY),
        AsyncStorage.getItem(NOTES_PREFS_KEY),
      ]);

      let resolvedView: 'grid' | 'list' = 'grid';
      if (rawPrefs) {
        try {
          const parsedPrefs = JSON.parse(rawPrefs) as { viewMode?: string };
          if (parsedPrefs.viewMode === 'list') resolvedView = 'list';
        } catch {
          // ignore
        }
      }

      if (rawNotes) {
        const parsed = JSON.parse(rawNotes) as NotesStoragePayload | LocalNote[];
        if (Array.isArray(parsed)) {
          set({ notes: parsed, viewMode: resolvedView, isLoaded: true });
          return;
        }
        if (parsed && typeof parsed === 'object' && Array.isArray(parsed.notes)) {
          set({ notes: parsed.notes, viewMode: resolvedView, isLoaded: true });
          return;
        }
      }

      const seed = createInitialNotes();
      set({ notes: seed, viewMode: resolvedView, isLoaded: true });
      await persistNotesList(seed);
    } catch {
      set({ notes: [], isLoaded: true });
    }
  },

  addNote: async ({ title, content, color = 'default', pinned = false }) => {
    const cleanTitle = title.trim();
    const cleanContent = content.trim();
    if (!cleanTitle && !cleanContent) return null;

    const now = Date.now();
    const note: LocalNote = {
      id: `note_${now}_${Math.random().toString(36).slice(2, 7)}`,
      title: cleanTitle,
      content: cleanContent,
      color,
      pinned,
      createdAt: now,
      updatedAt: now,
    };

    const next = [note, ...get().notes];
    set({ notes: next });
    await persistNotesList(next);
    return note;
  },

  updateNote: async (id, patch) => {
    const existing = get().notes.find((n) => n.id === id);
    if (!existing) return;

    const nextTitle = patch.title !== undefined ? patch.title.trim() : existing.title;
    const nextContent = patch.content !== undefined ? patch.content.trim() : existing.content;
    if (!nextTitle && !nextContent) {
      await get().deleteNote(id);
      return;
    }

    const updated: LocalNote = {
      ...existing,
      ...patch,
      title: nextTitle,
      content: nextContent,
      updatedAt: Date.now(),
    };

    const next = get()
      .notes.map((n) => (n.id === id ? updated : n))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    set({ notes: next });
    await persistNotesList(next);
  },

  deleteNote: async (id) => {
    const next = get().notes.filter((n) => n.id !== id);
    set({ notes: next });
    await persistNotesList(next);
  },

  togglePin: async (id) => {
    const target = get().notes.find((n) => n.id === id);
    if (!target) return;
    await get().updateNote(id, { pinned: !target.pinned });
  },

  toggleViewMode: async () => {
    const nextMode = get().viewMode === 'grid' ? 'list' : 'grid';
    set({ viewMode: nextMode });
    try {
      await AsyncStorage.setItem(NOTES_PREFS_KEY, JSON.stringify({ viewMode: nextMode }));
    } catch {
      // ignore
    }
  },
}));
