import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  Vibration,
  View,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  Info,
  LayoutGrid,
  List,
  MoreVertical,
  Pin,
  PinOff,
  Plus,
  Search,
  StickyNote,
  Trash2,
  X,
} from 'lucide-react-native';
import {
  getNoteColorStyle,
  useNotesStore,
  type LocalNote,
  type NoteColorKey,
} from '../../store/useNotesStore';
import { usePrivacyStore } from '../../store/usePrivacyStore';
import {
  authenticateBiometricsAsync,
  canAuthenticateBiometrics,
} from '../../lib/callAudio';
import { NoteEditorModal } from './NoteEditorModal';

interface GoogleKeepNotesAppProps {
  onUnlockToChatter: () => void;
  onPromptStateChange?: (active: boolean) => void;
}

function splitMasonryColumns(items: LocalNote[]): [LocalNote[], LocalNote[]] {
  const left: LocalNote[] = [];
  const right: LocalNote[] = [];
  let leftWeight = 0;
  let rightWeight = 0;

  for (const item of items) {
    const estWeight =
      60 +
      (item.title ? Math.min(item.title.length, 60) * 1.1 : 0) +
      Math.min(item.content.length, 240) * 0.7;

    if (leftWeight <= rightWeight) {
      left.push(item);
      leftWeight += estWeight;
    } else {
      right.push(item);
      rightWeight += estWeight;
    }
  }

  return [left, right];
}

export const GoogleKeepNotesApp: React.FC<GoogleKeepNotesAppProps> = ({
  onUnlockToChatter,
  onPromptStateChange,
}) => {
  const insets = useSafeAreaInsets();
  const {
    notes,
    viewMode,
    loadNotes,
    addNote,
    updateNote,
    deleteNote,
    togglePin,
    toggleViewMode,
  } = useNotesStore();
  const { biometricsEnabled } = usePrivacyStore();

  const [searchQuery, setSearchQuery] = useState('');
  const [menuVisible, setMenuVisible] = useState(false);
  const [editorVisible, setEditorVisible] = useState(false);
  const [editingNote, setEditingNote] = useState<LocalNote | null>(null);
  const [contextNote, setContextNote] = useState<LocalNote | null>(null);
  const unlockingRef = useRef(false);

  useEffect(() => {
    loadNotes();
  }, [loadNotes]);

  const filteredNotes = useMemo(() => {
    const q = searchQuery.toLowerCase().trim();
    if (!q) return notes;
    return notes.filter(
      (n) =>
        n.title.toLowerCase().includes(q) ||
        n.content.toLowerCase().includes(q)
    );
  }, [notes, searchQuery]);

  const pinnedNotes = useMemo(
    () => filteredNotes.filter((n) => n.pinned),
    [filteredNotes]
  );
  const otherNotes = useMemo(
    () => filteredNotes.filter((n) => !n.pinned),
    [filteredNotes]
  );

  const handleOpenNewNote = () => {
    setMenuVisible(false);
    setEditingNote(null);
    setEditorVisible(true);
  };

  const handleOpenExistingNote = (note: LocalNote) => {
    setEditingNote(note);
    setEditorVisible(true);
  };

  const handleLongPressNote = (note: LocalNote) => {
    if (Platform.OS === 'android') {
      try {
        Vibration.vibrate(16);
      } catch {
        // Ignore vibration failures
      }
    }
    setContextNote(note);
  };

  const handleSaveEditorNote = async (payload: {
    id?: string;
    title: string;
    content: string;
    color: NoteColorKey;
    pinned: boolean;
  }) => {
    if (payload.id) {
      await updateNote(payload.id, {
        title: payload.title,
        content: payload.content,
        color: payload.color,
        pinned: payload.pinned,
      });
    } else {
      await addNote({
        title: payload.title,
        content: payload.content,
        color: payload.color,
        pinned: payload.pinned,
      });
    }
  };

  const handleAboutPress = async () => {
    setMenuVisible(false);
    if (unlockingRef.current) return;

    const shouldVerifyBiometrics =
      Platform.OS === 'android' &&
      (biometricsEnabled || canAuthenticateBiometrics());

    if (!shouldVerifyBiometrics) {
      onUnlockToChatter();
      return;
    }

    unlockingRef.current = true;
    onPromptStateChange?.(true);
    try {
      const verified = await authenticateBiometricsAsync(
        'Verify identity',
        'Use your fingerprint or biometrics to continue'
      );
      if (verified) {
        onUnlockToChatter();
      }
    } finally {
      unlockingRef.current = false;
      onPromptStateChange?.(false);
    }
  };

  const renderNoteCard = (item: LocalNote) => {
    const palette = getNoteColorStyle(item.color);
    return (
      <TouchableOpacity
        key={item.id}
        activeOpacity={0.82}
        delayLongPress={360}
        onPress={() => handleOpenExistingNote(item)}
        onLongPress={() => handleLongPressNote(item)}
        style={[
          styles.noteCard,
          {
            backgroundColor: palette.bg,
            borderColor: palette.border,
          },
        ]}
      >
        {(Boolean(item.title) || item.pinned) && (
          <View style={styles.noteHeaderRow}>
            <Text style={styles.noteTitle} numberOfLines={2}>
              {item.title}
            </Text>
            {item.pinned && <Pin size={14} color="#5f6368" style={styles.pinIcon} />}
          </View>
        )}

        {Boolean(item.content) && (
          <Text style={styles.noteBody} numberOfLines={8}>
            {item.content}
          </Text>
        )}
      </TouchableOpacity>
    );
  };

  const renderSection = (label: string, items: LocalNote[], showLabel: boolean) => {
    if (items.length === 0) return null;
    const [leftCol, rightCol] = splitMasonryColumns(items);

    return (
      <View style={styles.sectionBlock}>
        {showLabel && <Text style={styles.sectionLabel}>{label}</Text>}
        {viewMode === 'grid' ? (
          <View style={styles.masonryRow}>
            <View style={styles.masonryCol}>{leftCol.map(renderNoteCard)}</View>
            <View style={styles.masonryCol}>{rightCol.map(renderNoteCard)}</View>
          </View>
        ) : (
          <View style={styles.listCol}>{items.map(renderNoteCard)}</View>
        )}
      </View>
    );
  };

  return (
    <SafeAreaView style={styles.root} edges={['top', 'left', 'right']}>
      {/* Signature Google Keep Top Search Pill with Grid Toggle + Right-Side 3 Dots */}
      <View style={styles.topSearchWrap}>
        <View style={styles.searchPill}>
          <Search size={19} color="#444746" />
          <TextInput
            value={searchQuery}
            onChangeText={setSearchQuery}
            placeholder="Search your notes"
            placeholderTextColor="#5f6368"
            style={styles.searchInput}
          />
          {Boolean(searchQuery) ? (
            <TouchableOpacity
              onPress={() => setSearchQuery('')}
              style={styles.barIconBtn}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            >
              <X size={18} color="#444746" />
            </TouchableOpacity>
          ) : (
            <TouchableOpacity
              onPress={toggleViewMode}
              style={styles.barIconBtn}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            >
              {viewMode === 'grid' ? (
                <List size={20} color="#444746" />
              ) : (
                <LayoutGrid size={19} color="#444746" />
              )}
            </TouchableOpacity>
          )}

          {/* Three Dots Overflow Menu Button (Right Side) */}
          <TouchableOpacity
            onPress={() => setMenuVisible(true)}
            style={styles.barIconBtn}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            activeOpacity={0.7}
          >
            <MoreVertical size={20} color="#444746" />
          </TouchableOpacity>
        </View>
      </View>

      {/* Main Notes Canvas */}
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={[
          styles.scrollContent,
          { paddingBottom: Math.max(insets.bottom, 16) + 92 },
        ]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {filteredNotes.length === 0 ? (
          <View style={styles.emptyWrap}>
            <View style={styles.emptyIconCircle}>
              <StickyNote size={40} color="#f9ab00" />
            </View>
            <Text style={styles.emptyTitle}>
              {searchQuery.trim() ? 'No matching notes' : 'Notes you add appear here'}
            </Text>
            <Text style={styles.emptySubtitle}>
              {searchQuery.trim()
                ? 'Try searching for another word.'
                : 'Tap the + button below to create a note.'}
            </Text>
          </View>
        ) : (
          <>
            {renderSection('PINNED', pinnedNotes, pinnedNotes.length > 0)}
            {renderSection('OTHERS', otherNotes, pinnedNotes.length > 0)}
          </>
        )}
      </ScrollView>

      {/* Google Keep Material Floating Action Button */}
      <TouchableOpacity
        onPress={handleOpenNewNote}
        activeOpacity={0.85}
        style={[
          styles.fab,
          { bottom: Math.max(insets.bottom, 16) + 16 },
        ]}
      >
        <Plus size={26} color="#001d35" strokeWidth={2.3} />
      </TouchableOpacity>

      {/* Right-Side Three Dots Overflow Menu */}
      <Modal
        visible={menuVisible}
        transparent
        animationType="fade"
        statusBarTranslucent
        onRequestClose={() => setMenuVisible(false)}
      >
        <Pressable style={styles.menuBackdrop} onPress={() => setMenuVisible(false)}>
          <View
            style={[
              styles.menuCard,
              { top: Math.max(insets.top, 20) + 54 },
            ]}
          >
            <TouchableOpacity
              onPress={handleOpenNewNote}
              style={styles.menuRow}
              activeOpacity={0.7}
            >
              <Plus size={18} color="#444746" />
              <Text style={styles.menuText}>New note</Text>
            </TouchableOpacity>

            <TouchableOpacity
              onPress={() => {
                setMenuVisible(false);
                toggleViewMode();
              }}
              style={styles.menuRow}
              activeOpacity={0.7}
            >
              {viewMode === 'grid' ? (
                <List size={18} color="#444746" />
              ) : (
                <LayoutGrid size={18} color="#444746" />
              )}
              <Text style={styles.menuText}>
                {viewMode === 'grid' ? 'Single-column view' : 'Multi-column view'}
              </Text>
            </TouchableOpacity>

            <View style={styles.menuDivider} />

            <TouchableOpacity
              onPress={handleAboutPress}
              style={styles.menuRow}
              activeOpacity={0.7}
            >
              <Info size={18} color="#444746" />
              <Text style={styles.menuText}>About</Text>
            </TouchableOpacity>
          </View>
        </Pressable>
      </Modal>

      {/* Long-Press Note Quick Actions Sheet */}
      <Modal
        visible={Boolean(contextNote)}
        transparent
        animationType="fade"
        statusBarTranslucent
        onRequestClose={() => setContextNote(null)}
      >
        <Pressable style={styles.sheetBackdrop} onPress={() => setContextNote(null)}>
          <Pressable style={styles.sheetCard} onPress={() => {}}>
            <Text style={styles.sheetTitle} numberOfLines={1}>
              {contextNote?.title || 'Note options'}
            </Text>

            <TouchableOpacity
              onPress={() => {
                if (contextNote) togglePin(contextNote.id);
                setContextNote(null);
              }}
              style={styles.sheetRow}
              activeOpacity={0.75}
            >
              {contextNote?.pinned ? (
                <PinOff size={19} color="#444746" />
              ) : (
                <Pin size={19} color="#444746" />
              )}
              <Text style={styles.sheetRowText}>
                {contextNote?.pinned ? 'Unpin note' : 'Pin note'}
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              onPress={() => {
                if (contextNote) deleteNote(contextNote.id);
                setContextNote(null);
              }}
              style={styles.sheetRow}
              activeOpacity={0.75}
            >
              <Trash2 size={19} color="#d93025" />
              <Text style={[styles.sheetRowText, { color: '#d93025' }]}>Delete</Text>
            </TouchableOpacity>
          </Pressable>
        </Pressable>
      </Modal>

      {/* Full-Screen Keep Note Editor */}
      <NoteEditorModal
        visible={editorVisible}
        note={editingNote}
        onSave={handleSaveEditorNote}
        onDelete={deleteNote}
        onClose={() => {
          setEditorVisible(false);
          setEditingNote(null);
        }}
      />
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: '#ffffff',
  },
  topSearchWrap: {
    paddingHorizontal: 14,
    paddingTop: 10,
    paddingBottom: 6,
    backgroundColor: '#ffffff',
  },
  searchPill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#eef2f7',
    borderRadius: 28,
    height: 50,
    paddingLeft: 16,
    paddingRight: 8,
    gap: 10,
  },
  searchInput: {
    flex: 1,
    fontSize: 15,
    color: '#1f1f1f',
    height: '100%',
  },
  barIconBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    justifyContent: 'center',
    alignItems: 'center',
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    paddingHorizontal: 12,
    paddingTop: 10,
    flexGrow: 1,
  },
  sectionBlock: {
    marginBottom: 14,
  },
  sectionLabel: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.9,
    color: '#5f6368',
    marginBottom: 8,
    marginLeft: 4,
  },
  masonryRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  masonryCol: {
    flex: 1,
    gap: 10,
  },
  listCol: {
    gap: 10,
  },
  noteCard: {
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  noteHeaderRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 6,
    marginBottom: 6,
  },
  noteTitle: {
    flex: 1,
    fontSize: 15.5,
    fontWeight: '600',
    color: '#1f1f1f',
    lineHeight: 20,
  },
  pinIcon: {
    marginTop: 3,
  },
  noteBody: {
    fontSize: 13.5,
    lineHeight: 19,
    color: '#3c4043',
  },
  emptyWrap: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 32,
    paddingVertical: 100,
    gap: 10,
  },
  emptyIconCircle: {
    width: 84,
    height: 84,
    borderRadius: 42,
    backgroundColor: '#fef7e0',
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 6,
  },
  emptyTitle: {
    fontSize: 17,
    fontWeight: '600',
    color: '#1f1f1f',
    textAlign: 'center',
  },
  emptySubtitle: {
    fontSize: 13.5,
    color: '#5f6368',
    textAlign: 'center',
  },
  fab: {
    position: 'absolute',
    right: 18,
    width: 56,
    height: 56,
    borderRadius: 16,
    backgroundColor: '#c2e7ff',
    justifyContent: 'center',
    alignItems: 'center',
    elevation: 6,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.22,
    shadowRadius: 8,
  },
  menuBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.14)',
  },
  menuCard: {
    position: 'absolute',
    right: 14,
    width: 210,
    backgroundColor: '#ffffff',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#e0e3e7',
    paddingVertical: 6,
    elevation: 10,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.18,
    shadowRadius: 12,
  },
  menuRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  menuText: {
    fontSize: 14.5,
    fontWeight: '500',
    color: '#1f1f1f',
  },
  menuDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: '#e0e3e7',
    marginVertical: 4,
  },
  sheetBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.45)',
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 28,
  },
  sheetCard: {
    width: '100%',
    maxWidth: 320,
    backgroundColor: '#ffffff',
    borderRadius: 16,
    paddingVertical: 14,
    paddingHorizontal: 8,
    elevation: 12,
  },
  sheetTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: '#1f1f1f',
    paddingHorizontal: 14,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#e0e3e7',
    marginBottom: 4,
  },
  sheetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 13,
  },
  sheetRowText: {
    fontSize: 15,
    fontWeight: '500',
    color: '#1f1f1f',
  },
});
