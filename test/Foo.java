package com.example;

public class Foo {
    private static final String VERSION;

    static {
        // Static initializer — runs on class load.
        VERSION = "1.0.0";
        System.out.println("Foo loaded, version=" + VERSION);
    }

    public static void main(String[] args) {
        Bar bar = new Bar();
        int n = bar.process("hello");
        System.out.println("got: " + n);
        System.out.println(Bar.describe());
    }
}
