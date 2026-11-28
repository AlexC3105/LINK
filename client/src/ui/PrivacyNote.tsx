import { StyleSheet, Text } from 'react-native';
import { colors, font, space } from './theme.ts';

/** The privacy boundary, shown on the sign-in screen and in the conversation sidebar. */
export function PrivacyNote() {
  return (
    <Text style={styles.privacy} testID="privacy-note">
      Local demonstration. Messages are stored as plain text and the server operator can read them. There is no
      end-to-end encryption and no TLS. Email addresses are not verified.
    </Text>
  );
}

const styles = StyleSheet.create({
  privacy: { color: colors.textMuted, fontSize: font.small, lineHeight: 20, marginTop: space.md },
});
