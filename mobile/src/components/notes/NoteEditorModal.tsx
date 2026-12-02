import React, { useEffect, useState } from 'react';
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ArrowLeft, Check, Palette, Pin, PinOff, Trash2 } from 'lucide-react-native';
import {
  KEEP_NOTE_COLORS,
  getNoteColorStyle,
  type LocalNote,
  type NoteColorKey,
} from '../../store/useNotesStore';

interface NoteEditorModalProps {
  visible: boolean;
  note: LocalNote | null;
  onSave: (payload: {
    id?: string;
    title: string;
    content: string;
    color: NoteColorKey;
    pinned: boolean;
  }) => Promise<void> | void;
  onDelete: (id: string) => Promise<void> | void;
  onClose: () => void;
}

function formatEditedTime(timestamp?: number): string {
  const date = timestamp ? new Date(timestamp) : new Date();
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export const NoteEditorModal: React.FC<NoteEditorModalProps> = ({
  visible,
  note,
  onSave,
  onDelete,
  onClose,
}) => {
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [color, setColor] = useState<NoteColorKey>('default');
  const [pinned, setPinned] = useState(false);
  const [showColors, setShowColors] = useState(false);

  useEffect(() => {
    if (visible) {
      setTitle(note?.title || '');
      setContent(note?.content || '');
      setColor(note?.color || 'default');
      setPinned(Boolean(note?.pinned));
      setShowColors(false);
    }
  }, [visible, note]);

  const activePalette = getNoteColorStyle(color);

  const handleSaveAndClose = async () => {
    const cleanTitle = title.trim();
    const cleanContent = content.trim();
    if (note) {
      await onSave({
        id: note.id,
        title: cleanTitle,
        content: cleanContent,
        color,
        pinned,
      });
    } else if (cleanTitle || cleanContent) {
      await onSave({
        title: cleanTitle,
        content: cleanContent,
        color,
        pinned,
      });
    }
    onClose();
  };

  const handleDeletePress = async () => {
    if (note?.id) {
      await onDelete(note.id);
    }
    onClose();
  };

  return (
    <Modal
      visible={visible}
      animationType="slide"
      transparent={false}
      onRequestClose={handleSaveAndClose}
    >
      <SafeAreaView
        style={[styles.container, { backgroundColor: activePalette.bg }]}
        edges={['top', 'bottom', 'left', 'right']}
      >
        <KeyboardAvoidingView
          style={styles.flex1}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
          {/* Top Toolbar */}
          <View style={styles.topBar}>
            <TouchableOpacity
              onPress={handleSaveAndClose}
              style={styles.iconBtn}
              hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
              activeOpacity={0.7}
            >
              <ArrowLeft size={22} color="#1f1f1f" />
            </TouchableOpacity>

            <View style={styles.rightActions}>
              <TouchableOpacity
                onPress={() => setPinned((prev) => !prev)}
                style={[styles.iconBtn, pinned && styles.iconBtnActive]}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                activeOpacity={0.7}
              >
                {pinned ? (
                  <PinOff size={20} color="#0b57d0" />
                ) : (
                  <Pin size={20} color="#444746" />
                )}
              </TouchableOpacity>

              <TouchableOpacity
                onPress={() => setShowColors((prev) => !prev)}
                style={[styles.iconBtn, showColors && styles.iconBtnActive]}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                activeOpacity={0.7}
              >
                <Palette size={20} color={showColors ? '#0b57d0' : '#444746'} />
              </TouchableOpacity>

              {note?.id && (
                <TouchableOpacity
                  onPress={handleDeletePress}
                  style={styles.iconBtn}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  activeOpacity={0.7}
                >
                  <Trash2 size={20} color="#444746" />
                </TouchableOpacity>
              )}
            </View>
          </View>

          {/* Editable Title & Note Content */}
          <ScrollView
            style={styles.editorScroll}
            contentContainerStyle={styles.editorContent}
            keyboardShouldPersistTaps="handled"
          >
            <TextInput
              value={title}
              onChangeText={setTitle}
              placeholder="Title"
              placeholderTextColor="#747775"
              multiline
              style={styles.titleInput}
            />

            <TextInput
              value={content}
              onChangeText={setContent}
              placeholder="Note"
              placeholderTextColor="#747775"
              multiline
              autoFocus={!note}
              textAlignVertical="top"
              style={styles.bodyInput}
            />
          </ScrollView>

          {/* Optional Color Picker Drawer */}
          {showColors && (
            <View style={[styles.paletteBar, { borderTopColor: activePalette.border }]}>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.paletteScroll}
              >
                {KEEP_NOTE_COLORS.map((item) => {
                  const selected = item.key === color;
                  return (
                    <TouchableOpacity
                      key={item.key}
                      onPress={() => setColor(item.key)}
                      activeOpacity={0.8}
                      style={[
                        styles.colorCircle,
                        {
                          backgroundColor: item.bg,
                          borderColor: selected ? '#0b57d0' : '#bdc1c6',
                          borderWidth: selected ? 2.5 : 1,
                        },
                      ]}
                    >
                      {selected && <Check size={16} color="#0b57d0" strokeWidth={2.8} />}
                    </TouchableOpacity>
                  );
                })}
              </ScrollView>
            </View>
          )}

          {/* Bottom Keep Status Bar */}
          <View style={[styles.bottomBar, { borderTopColor: activePalette.border }]}>
            <TouchableOpacity
              onPress={() => setShowColors((prev) => !prev)}
              style={styles.bottomColorTrigger}
              activeOpacity={0.7}
            >
              <Palette size={18} color="#444746" />
            </TouchableOpacity>

            <Text style={styles.editedText}>
              Edited {formatEditedTime(note?.updatedAt)}
            </Text>

            <TouchableOpacity
              onPress={handleSaveAndClose}
              style={styles.doneBtn}
              activeOpacity={0.8}
            >
              <Text style={styles.doneBtnText}>Done</Text>
            </TouchableOpacity>
          </View>
        </KeyboardAvoidingView>
      </SafeAreaView>
    </Modal>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  flex1: {
    flex: 1,
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  iconBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    justifyContent: 'center',
    alignItems: 'center',
  },
  iconBtnActive: {
    backgroundColor: 'rgba(11, 87, 208, 0.1)',
  },
  rightActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  editorScroll: {
    flex: 1,
  },
  editorContent: {
    paddingHorizontal: 20,
    paddingTop: 8,
    paddingBottom: 32,
    flexGrow: 1,
  },
  titleInput: {
    fontSize: 22,
    fontWeight: '600',
    color: '#1f1f1f',
    marginBottom: 12,
    paddingVertical: 4,
  },
  bodyInput: {
    fontSize: 16,
    lineHeight: 24,
    color: '#202124',
    minHeight: 280,
    flex: 1,
    paddingVertical: 4,
  },
  paletteBar: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingVertical: 10,
  },
  paletteScroll: {
    paddingHorizontal: 16,
    gap: 10,
    alignItems: 'center',
  },
  colorCircle: {
    width: 36,
    height: 36,
    borderRadius: 18,
    justifyContent: 'center',
    alignItems: 'center',
  },
  bottomBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  bottomColorTrigger: {
    width: 36,
    height: 36,
    borderRadius: 18,
    justifyContent: 'center',
    alignItems: 'center',
  },
  editedText: {
    fontSize: 12,
    color: '#5f6368',
  },
  doneBtn: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 16,
    backgroundColor: 'rgba(11, 87, 208, 0.1)',
  },
  doneBtnText: {
    fontSize: 13,
    fontWeight: '600',
    color: '#0b57d0',
  },
});
