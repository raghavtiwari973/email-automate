import 'package:flutter_test/flutter_test.dart';

import 'package:sapcon_mobile/api_service.dart';

void main() {
  group('ApiService.baseUrl', () {
    test('is an absolute HTTP(S) URL', () {
      final uri = Uri.parse(ApiService.baseUrl);
      expect(uri.hasScheme, isTrue);
      expect(uri.scheme == 'http' || uri.scheme == 'https', isTrue);
      expect(uri.host, isNotEmpty);
    });

    test('falls back to the emulator host on Android without an override', () {
      // On the test VM (non-web, non-Android) this resolves to localhost.
      final uri = Uri.parse(ApiService.baseUrl);
      expect(
        uri.host == '127.0.0.1' || uri.host == ApiService.defaultAndroidHost,
        isTrue,
      );
    });
  });
}
