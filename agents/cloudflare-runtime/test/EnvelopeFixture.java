import java.security.KeyFactory;
import java.security.SecureRandom;
import java.security.spec.X509EncodedKeySpec;
import java.util.Base64;
import javax.crypto.Cipher;
import javax.crypto.KEM;
import javax.crypto.spec.GCMParameterSpec;

/** Synthetic Java 25 sender. Prints only ephemeral fixture bytes. */
class EnvelopeFixture {
    public static void main(String[] args) throws Exception {
        var in = new java.io.BufferedReader(new java.io.InputStreamReader(System.in));
        var pub = KeyFactory.getInstance("ML-KEM").generatePublic(
            new X509EncodedKeySpec(Base64.getDecoder().decode(in.readLine())));
        var aad = Base64.getDecoder().decode(in.readLine());
        var value = Base64.getDecoder().decode(in.readLine());
        var sealed = KEM.getInstance("ML-KEM").newEncapsulator(pub).encapsulate(0, 32, "AES");
        var nonce = new byte[12];
        new SecureRandom().nextBytes(nonce);
        var cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, sealed.key(), new GCMParameterSpec(128, nonce));
        cipher.updateAAD(aad);
        var encoder = Base64.getUrlEncoder().withoutPadding();
        System.out.println(encoder.encodeToString(sealed.encapsulation()));
        System.out.println(encoder.encodeToString(nonce));
        System.out.println(encoder.encodeToString(cipher.doFinal(value)));
    }
}
