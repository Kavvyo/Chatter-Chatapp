import React, { useMemo } from 'react';
import { Text, type StyleProp, type TextStyle } from 'react-native';
import { openExternalUrl, parseTextWithLinks } from '../../lib/links';
import { useToastStore } from '../../store/useToastStore';

interface LinkifiedTextProps {
  text: string;
  style?: StyleProp<TextStyle>;
  linkColor: string;
  onLongPress?: () => void;
  previewOnly?: boolean;
}

export const LinkifiedText: React.FC<LinkifiedTextProps> = React.memo(
  ({ text, style, linkColor, onLongPress, previewOnly = false }) => {
    const segments = useMemo(() => parseTextWithLinks(text), [text]);
    const hasLinks = useMemo(() => segments.some((s) => s.type === 'link'), [segments]);

    if (!hasLinks) {
      return <Text style={style}>{text}</Text>;
    }

    return (
      <Text style={style}>
        {segments.map((seg, idx) =>
          seg.type === 'link' && seg.url ? (
            <Text
              key={`${idx}-${seg.text}`}
              onPress={
                previewOnly
                  ? undefined
                  : async () => {
                      const ok = await openExternalUrl(seg.url!);
                      if (!ok) {
                        useToastStore.getState().showToast('Unable to open this link', 'error');
                      }
                    }
              }
              onLongPress={previewOnly ? undefined : onLongPress}
              style={{
                color: linkColor,
                textDecorationLine: 'underline',
                fontWeight: '500',
              }}
            >
              {seg.text}
            </Text>
          ) : (
            <React.Fragment key={`${idx}-t`}>{seg.text}</React.Fragment>
          )
        )}
      </Text>
    );
  }
);
