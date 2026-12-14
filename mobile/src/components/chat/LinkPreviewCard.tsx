import React, { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Image } from 'expo-image';
import { ExternalLink } from 'lucide-react-native';
import type { ThemeColors } from '../../constants/themes';
import {
  fetchLinkPreview,
  getCachedLinkPreview,
  openExternalUrl,
  type LinkPreviewData,
} from '../../lib/links';
import { useToastStore } from '../../store/useToastStore';

interface LinkPreviewCardProps {
  url: string;
  theme: ThemeColors;
  isSender: boolean;
  onLongPress?: () => void;
  previewOnly?: boolean;
}

export const LinkPreviewCard: React.FC<LinkPreviewCardProps> = React.memo(
  ({ url, theme, isSender, onLongPress, previewOnly = false }) => {
    const [preview, setPreview] = useState<LinkPreviewData | null>(
      () => getCachedLinkPreview(url) ?? null
    );

    useEffect(() => {
      let active = true;
      const cached = getCachedLinkPreview(url);
      if (cached !== undefined) {
        setPreview(cached);
        return;
      }
      fetchLinkPreview(url).then((res) => {
        if (active) setPreview(res);
      });
      return () => {
        active = false;
      };
    }, [url]);

    if (!preview || (!preview.title && !preview.description && !preview.image)) {
      return null;
    }

    const cardBg = isSender
      ? 'rgba(0, 0, 0, 0.16)'
      : theme.isDark
      ? 'rgba(255, 255, 255, 0.06)'
      : 'rgba(15, 23, 42, 0.05)';
    const borderColor = isSender
      ? 'rgba(255, 255, 255, 0.16)'
      : theme.isDark
      ? 'rgba(255, 255, 255, 0.1)'
      : 'rgba(15, 23, 42, 0.09)';
    const titleColor = isSender ? theme.bubbleOutgoingText : theme.bubbleIncomingText;
    const mutedColor = isSender ? theme.bubbleOutgoingText + 'b8' : theme.baseContentMuted;

    return (
      <Pressable
        disabled={previewOnly}
        onPress={async () => {
          const ok = await openExternalUrl(preview.url || url);
          if (!ok) {
            useToastStore.getState().showToast('Unable to open this link', 'error');
          }
        }}
        onLongPress={previewOnly ? undefined : onLongPress}
        delayLongPress={320}
        style={({ pressed }) => [
          styles.card,
          {
            backgroundColor: cardBg,
            borderColor,
            opacity: pressed ? 0.85 : 1,
          },
        ]}
      >
        {Boolean(preview.image) && (
          <Image
            source={{ uri: preview.image }}
            style={styles.bannerImage}
            contentFit="cover"
            transition={180}
          />
        )}
        <View style={styles.body}>
          <View style={styles.domainRow}>
            <Text numberOfLines={1} style={[styles.domainText, { color: mutedColor }]}>
              {preview.siteName || preview.domain}
            </Text>
            <ExternalLink size={11.5} color={mutedColor} />
          </View>
          {Boolean(preview.title) && (
            <Text numberOfLines={2} style={[styles.title, { color: titleColor }]}>
              {preview.title}
            </Text>
          )}
          {Boolean(preview.description) && (
            <Text numberOfLines={2} style={[styles.description, { color: mutedColor }]}>
              {preview.description}
            </Text>
          )}
        </View>
      </Pressable>
    );
  }
);

const styles = StyleSheet.create({
  card: {
    marginTop: 6,
    marginBottom: 2,
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  bannerImage: {
    width: '100%',
    height: 128,
  },
  body: {
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 2,
  },
  domainRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
  },
  domainText: {
    fontSize: 11,
    fontWeight: '600',
    flexShrink: 1,
  },
  title: {
    fontSize: 13.5,
    fontWeight: '700',
    lineHeight: 18,
  },
  description: {
    fontSize: 12,
    lineHeight: 16,
  },
});
