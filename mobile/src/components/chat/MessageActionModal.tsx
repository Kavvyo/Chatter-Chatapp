import React from 'react';
import { Modal, Pressable, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { Copy, Pencil, Trash2 } from 'lucide-react-native';
import { useChatStore, type Message } from '../../store/useChatStore';
import { useThemeStore } from '../../store/useThemeStore';
import { useToastStore } from '../../store/useToastStore';
import { formatVoiceDuration } from '../../lib/voiceMessages';

interface MessageActionModalProps {
  visible: boolean;
  message: Message | null;
  isSender: boolean;
  peerId: string;
  onClose: () => void;
}

export const MessageActionModal: React.FC<MessageActionModalProps> = ({
  visible,
  message,
  isSender,
  peerId,
  onClose,
}) => {
  const { theme } = useThemeStore();
  const { showAlert, showToast } = useToastStore();
  const { setEditingMessage, deleteMessage } = useChatStore();

  if (!visible || !message) return null;

  const hasText = Boolean(message.text && message.text.trim().length > 0);
  const canCopy = hasText;
  const canEdit = Boolean(
    isSender &&
      hasText &&
      !message.isSticker &&
      !message.isVoice &&
      !message._id.startsWith('temp_')
  );

  const previewLabel = message.isVoice
    ? `Voice message${message.voiceDurationMs ? ` (${formatVoiceDuration(message.voiceDurationMs)})` : ''}`
    : message.isSticker
    ? message.isAnimated
      ? 'Animated sticker'
      : 'Sticker'
    : hasText
    ? message.text!.trim()
    : message.image
    ? 'Photo'
    : 'Message';

  const handleCopy = async () => {
    if (!message.text) return;
    onClose();
    try {
      await Clipboard.setStringAsync(message.text);
      showToast('Copied to clipboard', 'info');
    } catch {
      showToast('Could not copy message', 'error');
    }
  };

  const handleEdit = () => {
    onClose();
    setEditingMessage(message);
  };

  const handleDelete = () => {
    onClose();
    showAlert(
      'Delete Message',
      'Delete this message from both devices and the server?',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            await deleteMessage(message._id, peerId);
            showToast('Message deleted', 'info');
          },
        },
      ]
    );
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <Pressable style={styles.overlay} onPress={onClose}>
        <Pressable
          style={[
            styles.sheet,
            { backgroundColor: theme.base200, borderColor: theme.base300 },
          ]}
          onPress={() => {}}
        >
          {/* Compact selected message preview */}
          <View
            style={[
              styles.previewBox,
              { backgroundColor: theme.base100, borderColor: theme.base300 },
            ]}
          >
            <View style={[styles.previewAccent, { backgroundColor: theme.primary }]} />
            <Text
              style={[styles.previewText, { color: theme.baseContent }]}
              numberOfLines={2}
            >
              {previewLabel}
            </Text>
          </View>

          {canCopy && (
            <TouchableOpacity
              activeOpacity={0.75}
              onPress={handleCopy}
              style={styles.actionRow}
            >
              <View style={[styles.iconWrap, { backgroundColor: theme.primary + '1a' }]}>
                <Copy size={18} color={theme.primary} />
              </View>
              <Text style={[styles.actionText, { color: theme.baseContent }]}>Copy</Text>
            </TouchableOpacity>
          )}

          {canEdit && (
            <TouchableOpacity
              activeOpacity={0.75}
              onPress={handleEdit}
              style={[
                styles.actionRow,
                canCopy && {
                  borderTopWidth: StyleSheet.hairlineWidth,
                  borderTopColor: theme.base300,
                },
              ]}
            >
              <View style={[styles.iconWrap, { backgroundColor: theme.primary + '1a' }]}>
                <Pencil size={18} color={theme.primary} />
              </View>
              <Text style={[styles.actionText, { color: theme.baseContent }]}>Edit</Text>
            </TouchableOpacity>
          )}

          <TouchableOpacity
            activeOpacity={0.75}
            onPress={handleDelete}
            style={[
              styles.actionRow,
              (canCopy || canEdit) && {
                borderTopWidth: StyleSheet.hairlineWidth,
                borderTopColor: theme.base300,
              },
            ]}
          >
            <View style={[styles.iconWrap, { backgroundColor: theme.error + '1a' }]}>
              <Trash2 size={18} color={theme.error} />
            </View>
            <Text style={[styles.actionText, { color: theme.error }]}>Delete</Text>
          </TouchableOpacity>
        </Pressable>
      </Pressable>
    </Modal>
  );
};

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.48)',
    justifyContent: 'flex-end',
    padding: 16,
  },
  sheet: {
    borderRadius: 20,
    borderWidth: 1,
    padding: 14,
    gap: 6,
  },
  previewBox: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 9,
    gap: 10,
    marginBottom: 4,
  },
  previewAccent: {
    width: 3,
    alignSelf: 'stretch',
    borderRadius: 2,
  },
  previewText: {
    flex: 1,
    fontSize: 13.5,
    lineHeight: 19,
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 11,
    paddingHorizontal: 4,
  },
  iconWrap: {
    width: 36,
    height: 36,
    borderRadius: 11,
    justifyContent: 'center',
    alignItems: 'center',
  },
  actionText: {
    fontSize: 15.5,
    fontWeight: '600',
  },
});
