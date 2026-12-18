package com.example;

import java.util.ArrayList;
import java.util.List;

public class Hello {
    private static final String GREETING = "Hello from jdec-local!";
    private final List<String> entries = new ArrayList<>();

    public static void main(String[] args) {
        Hello h = new Hello();
        h.add("world");
        h.add("jdec");
        System.out.println(h.report());
    }

    public void add(String s) {
        this.entries.add(s);
    }

    public String report() {
        return GREETING + " entries=" + entries;
    }
}
