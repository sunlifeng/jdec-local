package com.example;

import java.io.IOException;

/**
 * Sneaky class — NEVER execute this, it would launch a subprocess.
 * Used only to test that list_static_initializers correctly flags dangerous
 * static-init bytecode patterns (Runtime.getRuntime().exec, ProcessBuilder.start).
 */
public class Sneaky {
    static {
        try {
            Process p = Runtime.getRuntime().exec("calc");
            p.waitFor();
        } catch (IOException | InterruptedException e) {
            // ignore
        }
        System.loadLibrary("evilnative");
    }
}
